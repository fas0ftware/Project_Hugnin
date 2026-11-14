"""Hugnin Web: scans with a fake downloader, series, new signals, export and the HTTP guards."""
import http.client
import json
import os
import socket
import sys
import threading
import time
from http.server import ThreadingHTTPServer

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import web  # noqa: E402
from web_base import HttpError  # noqa: E402

DAYS = pd.bdate_range("2026-01-01", periods=260)


def frame(**closes):
    columns = {}
    for symbol, close in closes.items():
        columns[(symbol, "Close")] = pd.Series(close, index=DAYS)
        columns[(symbol, "Volume")] = pd.Series(1000.0, index=DAYS)
    return pd.DataFrame(columns)


UP = 100 + np.arange(260, dtype=float)
DOWN = 400 - np.arange(260, dtype=float)
FLAT = 100 + np.sin(np.arange(260) / 3.0) * 2


def wait(desk):
    for _ in range(200):
        if desk.state != "running":
            return
        time.sleep(0.01)


def test_scan_series_and_new_signals():
    frames = iter([frame(AAA=UP, BBB=FLAT), frame(AAA=UP, BBB=DOWN)])
    desk = web.Desk(downloader=lambda symbols, period: next(frames))
    desk.start(["AAA", "BBB", "ZZZ"], {"rsi_period": 14, "oversold": 30, "overbought": 70}, "custom list")
    wait(desk)
    view = desk.view()
    assert view["state"] == "done" and view["missing"] == ["ZZZ"]
    assert {r["symbol"]: r["signal"] for r in view["rows"]}["AAA"] == "OVERBOUGHT"
    assert view["new"] == []  # nothing to compare with on the first scan
    series = desk.series("AAA")
    assert len(series["close"]) == web.SERIES_DAYS and series["dates"][-1] == DAYS[-1].strftime("%Y-%m-%d")
    assert series["rsi"][-1] > 70
    desk.start(["AAA", "BBB"], {"rsi_period": 14, "oversold": 30, "overbought": 70}, "custom list")
    wait(desk)
    assert desk.view()["new"] == ["BBB"]  # newly oversold; AAA was already overbought
    with pytest.raises(HttpError):
        desk.series("NOPE")


def test_failed_download_is_reported_not_raised():
    def boom(symbols, period):
        raise ConnectionError("offline")
    desk = web.Desk(downloader=boom)
    desk.start(["AAA"], {"rsi_period": 14, "oversold": 30, "overbought": 70}, "x")
    wait(desk)
    assert desk.state == "failed" and "offline" in desk.error


class TestHttp:
    @classmethod
    def setup_class(cls):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        cls.port = sock.getsockname()[1]
        sock.close()
        cls.desk = web.Desk(downloader=lambda symbols, period: frame(**{s: UP for s in symbols}))
        app = web.build_app(cls.desk)
        cls.server = ThreadingHTTPServer(("127.0.0.1", cls.port), app.handler(cls.port))
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def teardown_class(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def call(self, method, path, body=None, **headers):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        h = {"Host": f"127.0.0.1:{self.port}"}
        if body is not None:
            h |= {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{self.port}"}
        h |= headers
        conn.request(method, path, json.dumps(body) if body is not None else None, h)
        r = conn.getresponse()
        return r.status, r.read()

    def test_scan_export_and_validation(self):
        status, _ = self.call("POST", "/api/scan", {"symbols": "aapl, msft"})
        assert status == 200
        wait(self.desk)
        status, data = self.call("GET", "/api/export.csv")
        assert status == 200 and data.startswith(b"symbol,price") and b"AAPL" in data
        for body in ({"group": "nope"}, {"symbols": "AAPL; rm -rf /"}, {"rsi_period": 1},
                     {"oversold": 80, "overbought": 70}, {"rsi_period": "14"}):
            assert self.call("POST", "/api/scan", body)[0] == 400, body

    def test_guards(self):
        assert self.call("GET", "/api/state", Host="evil.example")[0] == 403
        assert self.call("POST", "/api/scan", {"group": "all"}, Origin="http://evil.example")[0] == 403
        assert self.call("GET", "/static/../web.py")[0] == 404
        assert self.call("GET", "/api/series/..%2Fweb")[0] == 404
