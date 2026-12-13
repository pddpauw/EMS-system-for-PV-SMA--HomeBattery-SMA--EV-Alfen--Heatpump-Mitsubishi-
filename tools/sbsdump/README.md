# sbsdump — network capture of the SMA battery on a Modbus fault

Small Python daemon for the Raspberry Pi that runs Node-RED. It keeps the last 7 minutes of traffic between the Pi and the SMA Sunny Boy Storage in RAM (`tcpdump` → ring buffer). When the EMS logs a battery Modbus fault, it writes the window around it to disk:

- `ems_logs/sbsdump/sbs_<date>_<time>.pcap` (5 min before to 1 min after the trigger, open in Wireshark);
- one `SNAPSHOT` line in `ems_logs/sbsdump/sbsdump_<date>.jsonl` with a summary: trigger, Modbus requests/answers/exceptions/unanswered, RTT p50/p95/max, TCP SYN/RST/FIN/retransmissions per side, ARP of the SBS, longest silence;
- one `STATUS` line per hour with the same Modbus statistics.

Triggers: `MODBUS_ERROR` from a battery node, `WRITER_ERROR` or `LATCH_SET` in the EMS incident log; a Modbus request without an answer after 5 s (own detection); `SIGUSR1` (manual). Limits: 30 min cooldown, max 24 per day, pcaps max 60 MB, everything kept 70 days. Read only: it sends nothing to the SBS and does not touch Node-RED.

It was written to find the cause of Modbus time-outs in December 2026. The cause turned out to be an SMA web page left open in a browser: the page polls the SBS every second, and the SBS then answers Modbus (and ping) late.

## Install

Set `sbs_ip` in `CFG` at the top of `ems_sbsdump.py`, then:

```sh
sudo apt install tcpdump
mkdir -p /home/pi/ems_sbsdump && cp ems_sbsdump.py /home/pi/ems_sbsdump/
sudo tee /etc/systemd/system/ems-sbsdump.service >/dev/null <<'UNIT'
[Unit]
Description=EMS: SBS network capture on Modbus fault (sbsdump v1)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 -u /home/pi/ems_sbsdump/ems_sbsdump.py
Restart=always
RestartSec=10
Nice=10
IOSchedulingClass=idle
MemoryMax=96M

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now ems-sbsdump
sudo systemctl kill -s USR1 ems-sbsdump   # test snapshot
```

It runs as root (tcpdump needs it) with low CPU and I/O priority.
