import pandas as pd, numpy as np, glob, os
D='./data/ems_prijsdata'
def cat(prefix, **kw):
    fs=sorted(glob.glob(f'{D}/{prefix}_*.csv.gz'))
    dfs=[pd.read_csv(f, **kw) for f in fs]
    dfs=[x for x in dfs if len(x)]
    return pd.concat(dfs, ignore_index=True)
def price(z):
    p=cat(f'prijs_{z}'); p['ts']=pd.to_datetime(p.ts_utc, utc=True); p=p.drop_duplicates('ts').set_index('ts').sort_index()
    return p.eur_mwh.resample('1h').mean()
def wx(kind):
    out={}
    for pt in ['be_midden','noordzee','de_noord','de_zuid','nl','fr_noord']:
        w=cat(f'{kind}_{pt}'); w['ts']=pd.to_datetime(w.ts_utc, utc=True); w=w.drop(columns='ts_utc').drop_duplicates('ts').set_index('ts').sort_index()
        w.columns=[pt+'|'+c for c in w.columns]; out[pt]=w
    return pd.concat(out.values(), axis=1)
if __name__=='__main__':
    for z in ['BE','DE','FR','NL']:
        s=price(z); print(z, s.index.min(), s.index.max(), len(s), s.isna().sum())
    f=wx('weervw'); print('fc', f.index.min(), f.index.max(), f.shape); print(f.isna().mean().sort_values().tail(8))
    f.to_pickle('./data/fc.pkl')
    a=wx('weer'); a.to_pickle('./data/era5.pkl'); print('era5', a.index.min(), a.index.max())
    pd.DataFrame({z:price(z) for z in ['BE','DE','FR','NL']}).to_pickle('./data/prices.pkl')
