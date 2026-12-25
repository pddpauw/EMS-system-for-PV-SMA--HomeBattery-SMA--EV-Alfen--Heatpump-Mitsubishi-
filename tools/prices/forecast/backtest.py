import sys; sys.argv=['x','200','15','bt','diff']
exec(open('train.py').read().split("mode=sys.argv[3]")[0])
import numpy as np, pandas as pd
it=int(sys.argv[1]) if False else None
for cfg in [dict(max_iter=200,max_leaf_nodes=15),dict(max_iter=400,max_leaf_nodes=31)]:
    C=dict(CFG); C.update(cfg)
    for k in (2,3,4,5):
        X,Y,D=build(k); lv=X[:,feat.FEATS.index('lvl7')]
        P=np.full(len(Y),np.nan)
        for m in range(1,13):
            ms=pd.Timestamp(2026,m,1).date(); me=(pd.Timestamp(2026,m,1)+pd.offsets.MonthBegin(1)).date()
            tr=D<ms-pd.Timedelta(days=k).to_pytimedelta(); te=(D>=ms)&(D<me)
            if te.sum()==0: continue
            mdl=HGB(**C).fit(X[tr],Y[tr]-lv[tr]); P[te]=mdl.predict(X[te])+lv[te]
        te=~np.isnan(P)
        lw=X[te][:,feat.FEATS.index('b_lw')]; m7=X[te][:,feat.FEATS.index('b_m7')]
        h2=te & (D>=pd.Timestamp('2026-07-01').date())
        print(cfg['max_iter'],cfg['max_leaf_nodes'],'D+%d'%k,'2026 MAE model %.1f vw %.1f m7 %.1f | H2 model %.1f vw %.1f'%(np.abs(P[te]-Y[te]).mean(),np.abs(lw-Y[te]).mean(),np.abs(m7-Y[te]).mean(),np.abs(P[h2]-Y[h2]).mean(),np.abs(X[h2][:,feat.FEATS.index('b_lw')]-Y[h2]).mean()))
