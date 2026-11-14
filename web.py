#!/usr/bin/env python3
"""Hugnin Web: the RSI scanner in the browser.

    python web.py                  # http://127.0.0.1:8743

Pick a group (or type symbols), set the RSI period and levels, scan. Every symbol
is placed on an RSI map from 0 to 100 and listed in a sortable table; click one
for its last six months of price and RSI. Signals that are new since the
previous scan are marked. Market data comes from Yahoo Finance in one batched
request, as in the terminal scanner. Local only: see web_base.py.

This is a learning tool, not investment advice.
"""
import argparse
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

import scanner
import watchlist
from rsi import OVERBOUGHT_LEVEL, OVERSOLD_LEVEL, RSI_PERIOD, calculate_rsi_series
from web_base import App, HttpError, field

HERE = Path(__file__).resolve().parent
SERIES_DAYS = 126  # about six months of trading days
MAX_SYMBOLS = 150


class Desk:
    def __init__(self, downloader=scanner.download):
        self.downloader = downloader
        self.lock = threading.Lock()
        self.state = "idle"
        self.error = None
        self.frame = None
        self.rows = []
        self.missing = []
        self.previous = None
        self.new = []
        self.settings = {}
        self.finished = None
        self.started = None
        self.took = None

    def view(self):
        return {"state": self.state, "error": self.error, "rows": self.rows, "missing": self.missing,
                "new": self.new, "settings": self.settings, "finished": self.finished,
                "took": self.took, "summary": scanner.summary(self.rows) if self.rows else None,
                "groups": watchlist.group_names()}

    def start(self, symbols, settings, label):
        with self.lock:
            if self.state == "running":
                raise HttpError(409, "a scan is already running")
            self.state, self.error, self.started = "running", None, time.monotonic()
        threading.Thread(target=self._run, args=(symbols, settings, label), daemon=True).start()

    def _run(self, symbols, settings, label):
        try:
            frame = self.downloader(symbols, "1y")
            rows = scanner.analyze_frame(frame, symbols, **settings) if frame is not None and len(frame) else []
            if not rows:
                raise RuntimeError("no data came back (offline, or Yahoo Finance did not answer)")
            found = {r["symbol"] for r in rows}
            with self.lock:
                self.new = [r["symbol"] for r in scanner.new_signals(self.previous, rows)] if self.previous else []
                self.previous = rows
                self.frame, self.rows = frame, rows
                self.missing = [s for s in symbols if s not in found]
                self.settings = settings | {"label": label, "count": len(symbols)}
                self.finished = datetime.now().isoformat(timespec="seconds")
                self.took = round(time.monotonic() - self.started, 1)
                self.state = "done"
        except Exception as exc:  # network and data errors are shown on the page
            with self.lock:
                self.state, self.error = "failed", f"{type(exc).__name__}: {exc}"[:300]

    def series(self, symbol):
        with self.lock:
            frame, settings = self.frame, self.settings
        if frame is None or symbol not in {r["symbol"] for r in self.rows}:
            raise HttpError(404, "scan first")
        part = frame[symbol] if hasattr(frame.columns, "levels") and symbol in frame.columns.get_level_values(0) else frame
        close = part["Close"].dropna()
        rsi = calculate_rsi_series(close, settings.get("rsi_period", RSI_PERIOD))
        tail = close.tail(SERIES_DAYS)
        return {"symbol": symbol, "dates": [d.strftime("%Y-%m-%d") if hasattr(d, "strftime") else str(d) for d in tail.index],
                "close": [round(float(x), 4) for x in tail],
                "rsi": [None if x != x else round(float(x), 1) for x in rsi.reindex(tail.index)],
                "oversold": settings.get("oversold", OVERSOLD_LEVEL), "overbought": settings.get("overbought", OVERBOUGHT_LEVEL)}


def build_app(desk: Desk) -> App:
    app = App(HERE / "static")

    @app.get("/api/state")
    def state(query):
        return desk.view()

    @app.get("/api/groups")
    def groups(query):
        return {name: watchlist.GROUPS[name] for name in watchlist.group_names()}

    @app.post("/api/scan")
    def scan(body):
        group = field(body, "group", required=False, max_len=40, default="all")
        custom = field(body, "symbols", required=False, max_len=2000, default="")
        period = field(body, "rsi_period", int, required=False, default=RSI_PERIOD)
        oversold = field(body, "oversold", int, required=False, default=OVERSOLD_LEVEL)
        overbought = field(body, "overbought", int, required=False, default=OVERBOUGHT_LEVEL)
        if not 2 <= period <= 50:
            raise HttpError(400, "RSI period: 2 to 50 days")
        if not 1 <= oversold < overbought <= 99:
            raise HttpError(400, "levels: 1 ≤ oversold < overbought ≤ 99")
        if custom:
            try:
                symbols = scanner.parse_symbols(custom)
            except ValueError as exc:
                raise HttpError(400, str(exc))
            label = "custom list"
        else:
            if group not in ("all", "us", *watchlist.group_names()):
                raise HttpError(400, "unknown group")
            symbols = watchlist.get_symbols(group)
            label = group
        if not symbols or len(symbols) > MAX_SYMBOLS:
            raise HttpError(400, f"1 to {MAX_SYMBOLS} symbols")
        desk.start(symbols, {"rsi_period": period, "oversold": oversold, "overbought": overbought}, label)
        return desk.view()

    @app.get(r"/api/series/(?P<symbol>[A-Za-z0-9.^=\-]{1,20})")
    def series(query, symbol):
        return desk.series(symbol.upper())

    @app.get("/api/export.csv")
    def export(query):
        if not desk.rows:
            raise HttpError(404, "scan first")
        lines = [",".join(scanner.FIELDS)]
        for row in desk.rows:
            lines.append(",".join("" if row.get(k) is None else str(row[k]) for k in scanner.FIELDS))
        return ("\n".join(lines) + "\n").encode(), "text/csv; charset=utf-8", \
            {"Content-Disposition": 'attachment; filename="hugnin-scan.csv"'}

    return app


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Hugnin Web: RSI scanner in the browser (local only)")
    parser.add_argument("--port", type=int, default=8743)
    args = parser.parse_args(argv)
    build_app(Desk()).serve(args.port, "Hugnin Web")
    return 0


if __name__ == "__main__":
    sys.exit(main())
