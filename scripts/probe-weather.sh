#!/usr/bin/env bash
# One-off: saves small samples of each weather data source to probe/ so the formats can be checked.
set -u
mkdir -p probe
K=https://api.elections.kalshi.com/trade-api/v2
IEM=https://mesonet.agron.iastate.edu
g() { curl -sS -L --max-time 60 "$2" -o "probe/$1" -w "$1 %{http_code} %{size_download}\n" >> probe/status.txt || echo "$1 failed" >> probe/status.txt; }
: > probe/status.txt
g cli.json "$IEM/json/cli.py?station=KNYC&year=2025"
g asos.csv "$IEM/cgi-bin/request/asos.py?station=NYC&data=tmpf&data=max_temp_6hr&year1=2025&month1=7&day1=1&year2=2025&month2=7&day2=3&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&direct=no&report_type=3&report_type=4"
g nbs.csv "$IEM/cgi-bin/request/mos.py?station=KNYC&model=NBS&sts=2025-07-01T00:00Z&ets=2025-07-02T00:00Z&format=csv"
g gfs.csv "$IEM/cgi-bin/request/mos.py?station=KNYC&model=GFS&sts=2025-07-01T00:00Z&ets=2025-07-02T00:00Z&format=csv"
g events.json "$K/events?series_ticker=KXHIGHNY&status=settled&limit=3&with_nested_markets=true"
g hist_events.json "$K/historical/events?series_ticker=KXHIGHNY&limit=3&with_nested_markets=true"
T=$(python3 -c "import json;e=json.load(open('probe/events.json'))['events'];print(e[0]['markets'][0]['ticker'])" 2>/dev/null)
echo "ticker $T" >> probe/status.txt
NOW=$(date +%s)
g candles.json "$K/series/KXHIGHNY/markets/$T/candlesticks?start_ts=$((NOW-3*86400))&end_ts=$NOW&period_interval=1"
g old_events.json "$K/events?series_ticker=KXHIGHNY&status=settled&limit=200&with_nested_markets=false"
for f in probe/*; do [ "$(stat -c%s "$f")" -gt 60000 ] && head -c 60000 "$f" > "$f.tmp" && mv "$f.tmp" "$f"; done
true
