import pandas as pd, numpy as np, json, sys, warnings; warnings.filterwarnings('ignore')
from sklearn.ensemble import HistGradientBoostingRegressor as HGB
from datetime import timedelta
sys.path.insert(0,'.'); import feat
P=pd.read_pickle('./data/prices.pkl'); FC=pd.read_pickle('./data/fc.pkl')
be=P['BE']; loc=be.index.tz_convert('Europe/Brussels')
df=pd.DataFrame({'p':be.values,'ld':loc.date,'h':loc.hour})
day=df.groupby(['ld','h']).p.mean().unstack().dropna()
dayp={d:list(day.loc[d].values) for d in day.index}
fcl=FC.index.tz_convert('Europe/Brussels'); fc=FC.copy(); fc['ld']=fcl.date; fc['h']=fcl.hour; fc=fc.groupby(['ld','h']).mean()
fcd={k:v for k,v in zip(fc.index, fc.to_dict('records'))}
H=feat.holidays(2023,2027)
LEAD={2:2,3:3,4:5,5:5}
CFG=dict(max_iter=int(sys.argv[1]) if len(sys.argv)>1 else 200, learning_rate=0.08, max_leaf_nodes=int(sys.argv[2]) if len(sys.argv)>2 else 15, min_samples_leaf=40, l2_regularization=1.0, random_state=0)
def build(k):
    X=[];Y=[];D=[]
    for T in day.index:
        L=T-timedelta(k-1)
        for h in range(24):
            w=fcd.get((T,h))
            if w is None: continue
            wx={kk.replace('_previous_day%d'%LEAD[k],''):v for kk,v in w.items() if kk.endswith('_previous_day%d'%LEAD[k])}
            r=feat.row(T,L,h,dayp,wx,H)
            if r is None: continue
            X.append(r);Y.append(dayp[T][h]);D.append(T)
    return np.array(X,float),np.array(Y),np.array(D)
mode=sys.argv[3] if len(sys.argv)>3 else 'bt'
TGT=sys.argv[4] if len(sys.argv)>4 else 'abs'
out={}
for k in (2,3,4,5):
    X,Y,D=build(k)
    if mode=='bt':
        tr=D<pd.Timestamp('2026-07-01').date(); te=D>=pd.Timestamp('2026-07-01').date()
        lv=X[:,feat.FEATS.index('lvl7')]
        if TGT=='diff': m=HGB(**CFG).fit(X[tr],Y[tr]-lv[tr]); p=m.predict(X[te])+lv[te]
        elif TGT=='ratio': m=HGB(**CFG).fit(X[tr],Y[tr]/np.maximum(20,lv[tr])); p=m.predict(X[te])*np.maximum(20,lv[te])
        else: m=HGB(**CFG).fit(X[tr],Y[tr]); p=m.predict(X[te])
        lw=X[te][:,feat.FEATS.index('b_lw')]
        print(k,'test 2e helft 2026: MAE',round(np.abs(p-Y[te]).mean(),1),'vorige week',round(np.abs(lw-Y[te]).mean(),1),'n',te.sum())
    else:
        lv=X[:,feat.FEATS.index('lvl7')]
        m=HGB(**CFG).fit(X,Y-lv)
        mae={2:37.7,3:40.9,4:45.8,5:46.2}[k]   # monthly-retrain backtest, 2nd half 2026 (EUR/MWh)
        rel=0
        trees=[]
        for it in m._predictors:
            nd=it[0].nodes
            trees.append([[int(n['feature_idx']),float(n['num_threshold']),int(n['missing_go_to_left']),int(n['left']),int(n['right']),int(n['is_leaf']),float(n['value'])] for n in nd])
        out[str(k)]={'base':float(m._baseline_prediction.ravel()[0]) if hasattr(m._baseline_prediction,'ravel') else float(m._baseline_prediction),'trees':trees,'mae':round(mae,1),'rel':round(rel,3),'n':int(len(Y))}
        # self-check: pure python predict == sklearn
        def pp(x):
            s=out[str(k)]['base']
            for t in trees:
                i=0
                while not t[i][5]:
                    f,thr,ml,l,r_,_,_=t[i]; v=x[f]
                    i = (l if ml else r_) if v!=v else (l if v<=thr else r_)
                s+=t[i][6]
            return s + x[feat.FEATS.index('lvl7')]
        idx=np.random.RandomState(0).choice(len(X),300,replace=False)
        diff=max(abs(pp(list(X[i]))-(m.predict(X[i:i+1])[0]+X[i,feat.FEATS.index('lvl7')])) for i in idx)
        print(k,'trained n',len(Y),'trees',len(trees),'nodes',sum(len(t) for t in trees),'MAE(bt)',round(mae,1),'max diff',diff)
if mode!='bt':
    json.dump({'v':1,'target':'y-lvl7','trained':str(pd.Timestamp.now().date()),'feats':feat.FEATS,'lead_weather':LEAD,'models':out},open('model.json','w'),separators=(',',':'))
