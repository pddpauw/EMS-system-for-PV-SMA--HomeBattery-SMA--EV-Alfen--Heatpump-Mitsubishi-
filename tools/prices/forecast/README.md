# Price outlook D+2..D+5

Indicative all-in price per hour for the 4 days after the known day-ahead prices (BE).

| File | Runs on | What |
|---|---|---|
| `../ems_prijsdata_v1.py` | Pi | Downloads the history: ENTSO-E day-ahead prices (BE, DE, FR, NL) and Open-Meteo weather (reanalysis + historical forecasts) for 6 points, into `ems_prijsdata.tgz`. |
| `load.py` | PC | Unpacks the CSVs (`./data/ems_prijsdata/`) into `prices.pkl`, `fc.pkl`, `era5.pkl`. |
| `feat.py` | both | Features shared by training and prediction (price level of the last 7 days, hour, weekday, holidays, weather forecast per point). |
| `train.py` | PC | `python3 train.py 200 15 final y-lvl7` trains one gradient-boosted model per lead day (scikit-learn `HistGradientBoostingRegressor`) and writes `model.json` (plain JSON trees). |
| `backtest.py` | PC | Walk-forward backtest with a monthly retrain. |
| `model.json` | Pi | The trained model (Dec 2026). |
| `ems_prijsprognose.py` | Pi | Fetches the recent prices (ENTSO-E, token from `ems_geheim.json`) and the Open-Meteo forecast, predicts with `model.json` in plain Python (no numpy/sklearn), prints one JSON line for Node-RED. |

The target is the price minus the mean of the last 7 days, so the model does not have to
extrapolate the price level. Backtest 2026 (MAE, €/MWh spot): D+2 28.4, D+3 30.9, D+4 35.0,
D+5 35.2, against 44 for "same hour last week". The dashboard shows it as cheap / average /
expensive per hour, the cheapest 3-hour block and an uncertainty band; no control decision uses it.
