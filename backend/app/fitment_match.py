"""
Pure helpers for fitment research (no web framework, no database), so they can be tested on their own.

  find_machines(text, makes, models)  -> machines (make + model + years) mentioned in a product name / description
  match_model(make_text, model_text, makes, models) -> (make row, model row) from the site's lists, or (None, None)
  extract_json(text)                  -> first JSON object found in an AI reply, or None

`makes`  = [{"id", "name"}]            `models` = [{"id", "make_id", "name"}]
A year_to of 9999 means "and newer".
"""
import json
import re
from typing import Optional

OPEN_END = 9999
_ALIASES = {"canam": "can-am", "can am": "can-am", "gasgas": "gas gas", "arctic cat": "arctic cat", "arcticcat": "arctic cat", "artic cat": "arctic cat", "articcat": "arctic cat"}


def _norm(s: str) -> str:
    """Lower case letters and digits only: 'Can-Am' and 'CanAm' and 'can am' all become 'canam'."""
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def _year(tok: str) -> Optional[int]:
    tok = tok.strip()
    if len(tok) == 4 and tok.isdigit():
        y = int(tok)
        return y if 1950 <= y <= 2035 else None
    if len(tok) == 2 and tok.isdigit():
        y = int(tok)
        return 2000 + y if y <= 35 else 1900 + y
    return None


_RANGE = re.compile(r"(?<![\d])((?:19|20)\d{2}|\d{2})\s*(?:-|–|to|thru|through)\s*((?:19|20)\d{2}|\d{2})(?![\d])", re.I)
_PLUS = re.compile(r"(?<![\d])((?:19|20)\d{2})\s*\+", re.I)
_SINGLE = re.compile(r"(?<![\d-])((?:19|20)\d{2})(?![\d+-])")


def find_years(text: str) -> tuple[list[tuple[int, int]], bool]:
    """Year ranges in the text. Second value is True when the text holds several separate ranges (the person must choose)."""
    spans: list[tuple[int, int]] = []
    taken: list[tuple[int, int]] = []
    for m in _RANGE.finditer(text):
        a, b = _year(m.group(1)), _year(m.group(2))
        if a and b and a <= b:
            spans.append((a, b))
            taken.append(m.span())
    for m in _PLUS.finditer(text):
        a = _year(m.group(1))
        if a and not any(s <= m.start() < e for s, e in taken):
            spans.append((a, OPEN_END))
            taken.append(m.span())
    singles = [int(m.group(1)) for m in _SINGLE.finditer(text) if not any(s <= m.start() < e for s, e in taken)]
    if singles and not spans:
        spans.append((min(singles), max(singles)))
        if len(singles) > 1 and max(singles) - min(singles) > len(singles):
            return spans, True
    elif singles:
        spans.extend((y, y) for y in singles)
    return spans, len(spans) > 1


def _find_all(hay: str, needle: str) -> list[tuple[int, int]]:
    out, i = [], 0
    while needle:
        j = hay.find(needle, i)
        if j < 0:
            break
        out.append((j, j + len(needle)))
        i = j + 1
    return out


def find_machines(text: str, makes: list[dict], models: list[dict]) -> list[dict]:
    """Machines named in the text. A model counts when its name appears; the make raises confidence when it sits just before it."""
    low = re.sub(r"[^a-z0-9 ]+", " ", (text or "").lower().replace("-", ""))
    low = re.sub(r"\s+", " ", low)
    compact = low.replace(" ", "")
    make_by_id = {m["id"]: m for m in makes}
    make_pos = {m["id"]: _find_all(compact, _norm(m["name"])) for m in makes}
    hits = []
    for md in sorted(models, key=lambda x: -len(_norm(x["name"]))):
        n = _norm(md["name"])
        if len(n) < 3:
            if not make_pos.get(md["make_id"]):
                continue
        for start, end in _find_all(compact, n):
            # a longer model already matched at this spot swallows the shorter one (RZR 900 over RZR)
            if any(s <= start and end <= e for s, e, _ in hits):
                continue
            near = any(0 <= start - mend <= 3 for (_, mend) in make_pos.get(md["make_id"], []))
            if len(n) < 4 and not near:
                continue
            hits.append((start, end, (md, near)))
    spans, many = find_years(text or "")
    out = []
    seen = set()
    for _, _, (md, near) in sorted(hits, key=lambda h: h[0]):
        if md["id"] in seen:
            continue
        seen.add(md["id"])
        mk = make_by_id.get(md["make_id"], {})
        note = ""
        yf = yt = None
        if len(spans) == 1:
            yf, yt = spans[0]
        elif many:
            note = "several separate year ranges in the text; choose the years"
        else:
            note = "no years in the text"
        out.append({
            "make": mk.get("name"), "make_id": md["make_id"], "model": md["name"], "model_id": md["id"],
            "year_from": yf, "year_to": yt, "years_note": note,
            "confidence": "high" if near and yf else "medium",
        })
    return out


def match_model(make_text: str, model_text: str, makes: list[dict], models: list[dict]):
    """Find the site's make and model for text from the AI or a catalog. Exact normalized match first, then 'starts with'."""
    mk_n = _norm(make_text)
    mk_n = _norm(_ALIASES.get((make_text or "").lower().strip(), make_text))
    make = next((m for m in makes if _norm(m["name"]) == mk_n), None)
    if not make:
        return None, None
    mo_n = _norm(model_text)
    mine = [m for m in models if m["make_id"] == make["id"]]
    exact = next((m for m in mine if _norm(m["name"]) == mo_n), None)
    if exact:
        return make, exact
    cands = [m for m in mine if mo_n.startswith(_norm(m["name"])) and len(_norm(m["name"])) >= 3]
    if cands:
        return make, max(cands, key=lambda m: len(_norm(m["name"])))
    return None, None


def extract_json(text: str):
    """First balanced {...} object in an AI reply (ignores code fences and chatter around it)."""
    s = text or ""
    i = s.find("{")
    while i >= 0:
        depth, in_str, esc = 0, False, False
        for j in range(i, len(s)):
            c = s[j]
            if in_str:
                if esc:
                    esc = False
                elif c == "\\":
                    esc = True
                elif c == '"':
                    in_str = False
            elif c == '"':
                in_str = True
            elif c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(s[i:j + 1])
                    except ValueError:
                        break
        i = s.find("{", i + 1)
    return None


# --------------------------------------------------------------------------
# pasted catalog fitment (distributor "Fitment" tab, expanded and copied)
# --------------------------------------------------------------------------
# Makes the pasted lists are known to use; used besides the site's own makes to tell a make line from a model line.
KNOWN_MAKES = [
    "BMW", "Buell", "Ducati", "Harley Davidson", "Harley-Davidson", "Honda", "Kawasaki", "Suzuki", "Yamaha",
    "Triumph", "KTM", "Aprilia", "Moto Guzzi", "Indian", "Victory", "Husqvarna", "MV Agusta", "Can-Am",
    "Polaris", "Arctic Cat", "Ski-Doo", "Sea-Doo", "Royal Enfield", "Benelli", "Vespa", "Piaggio", "Beta", "Gas Gas",
]


def _is_year_line(s: str) -> Optional[int]:
    s = s.strip()
    if re.fullmatch(r"(19|20)\d{2}", s):
        y = int(s)
        return y if 1900 <= y <= 2035 else None
    return None


# One line per model with its year range:   "HONDA Rancher 420 4x4 EPS 2020 - 2024"
_RANGE_LINE = re.compile(r"^(?P<head>.+?)\s+(?P<a>(?:19|20)\d{2})\s*(?:-|\u2013|\u2014|to)\s*(?P<b>(?:19|20)\d{2})$", re.I)


def _split_make(head: str, known: set[str]) -> tuple[str, str]:
    """Split 'HONDA Rancher 420 4x4' into ('HONDA', 'Rancher 420 4x4'). Prefers the longest leading run of words
    that is a known make (so 'Harley Davidson' and 'Can-Am' stay whole); otherwise the first word."""
    words = head.split(" ")
    for n in range(min(3, len(words) - 1), 0, -1):
        if _norm(" ".join(words[:n])) in known:
            return " ".join(words[:n]), " ".join(words[n:])
    return words[0], " ".join(words[1:])


def _tidy_make(name: str, known_names: dict[str, str]) -> str:
    """Use the spelling a known make already has; otherwise 'HONDA' -> 'Honda' (short all-caps names like BMW stay)."""
    k = known_names.get(_norm(name))
    if k:
        return k
    if name.isupper() and len(name) > 3:
        return name.title()
    return name


def _add_note(line: str, last, warnings: list[str]) -> None:
    """Put an "Application Note: Front" line on the model line above it. last is (notes by year, years) or None."""
    note = " ".join(_APPLICATION_LINE.match(line).group(1).split())[:200]
    if last is None:
        warnings.append(f"Ignored \"{line}\": there is no model above it.")
        return
    for year in last[1]:
        have = last[0].setdefault(year, []) if note else []
        if note and note not in have:
            have.append(note)


def _parse_range_paste(lines: list[str], known: set[str], known_names: dict[str, str]) -> Optional[dict]:
    """Parse the one-line-per-model format. Returns None when the text is not in that format."""
    body = [ln for ln in lines if not re.match(r"(?i)^notes?\s*[:\-]", ln)]
    hits = [_RANGE_LINE.match(ln) for ln in body if not _APPLICATION_LINE.match(ln)]
    if not hits or sum(1 for h in hits if h) * 2 < len(hits):
        return None
    makes: dict[str, dict] = {}
    order: list[str] = []
    warnings: list[str] = []
    notes: dict[tuple, dict] = {}
    last = None
    for ln in body:
        if _APPLICATION_LINE.match(ln):
            _add_note(ln, last, warnings)
            continue
        h, last = _RANGE_LINE.match(ln), None
        if not h:
            warnings.append(f"Ignored \"{ln}\": no year range at the end.")
            continue
        a, b = int(h.group("a")), int(h.group("b"))
        if a > b:
            a, b = b, a
        if b > 2035 or b - a > 80:
            warnings.append(f"Ignored \"{ln}\": the years look wrong.")
            continue
        make_raw, model = _split_make(h.group("head").strip(), known)
        if not model:
            warnings.append(f"Ignored \"{ln}\": no model after the make.")
            continue
        make = _tidy_make(make_raw, known_names)
        mk = makes.setdefault(_norm(make), {"make": make, "models": {}})
        if _norm(make) not in order:
            order.append(_norm(make))
        mk["models"].setdefault(model, set()).update(range(a, b + 1))
        last = (notes.setdefault((_norm(make), model), {}), range(a, b + 1))
    out = []
    for key in order:
        mk = makes[key]
        models = [{"model": name, "years": sorted(ys), "notes": notes.get((key, name), {})} for name, ys in mk["models"].items()]
        models.sort(key=lambda m: m["model"].lower())
        out.append({"make": mk["make"], "models": models})
    return {"makes": out, "warnings": warnings[:50]}



# A table with one row per year:   "2006<tab>Yamaha<tab>Blaster 200"   (under an optional "Year Make Model" heading)
def _parse_table_paste(text: str, known: set[str], known_names: dict[str, str]) -> Optional[dict]:
    """Parse the Year / Make / Model table. Returns None when the text is not in that format. A model written as a
    link, "[Blaster 200](https://...)", is just its name. Without tabs, the make must be one we know."""
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    lines = [re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", ln) for ln in lines]
    head = [ln for ln in lines if re.fullmatch(r"(?i)year\s+make\s+model", ln)]
    body = [ln for ln in lines if ln not in head and not re.match(r"(?i)^notes?\s*[:\-]", ln)]
    rows, bad = [], []
    noted, last = [], None  # application note lines, each with the row above it
    for ln in body:
        if _APPLICATION_LINE.match(ln):
            noted.append((ln, last))
            continue
        last = None
        cells = [re.sub(r"\s+", " ", c).strip() for c in ln.split("\t") if c.strip()]
        if len(cells) >= 3 and _is_year_line(cells[0]):
            rows.append((int(cells[0]), cells[1], cells[2]))
            last = rows[-1]
            continue
        m = re.match(r"^((?:19|20)\d{2})\s+(.+)$", re.sub(r"\s+", " ", ln))
        make, model = _split_make(m.group(2), known) if m else ("", "")
        if model and (head or _norm(make) in known) and _is_year_line(m.group(1)):
            rows.append((int(m.group(1)), make, model))
            last = rows[-1]
        else:
            bad.append(ln)
    if not rows or len(rows) < len(bad):
        return None
    makes: dict[str, dict] = {}
    for year, make_raw, model in rows:
        make = _tidy_make(make_raw, known_names)
        mk = makes.setdefault(_norm(make), {"make": make, "models": {}})
        mk["models"].setdefault(model, set()).add(year)
    notes: dict[tuple, dict] = {}
    warnings = [f"Ignored \"{ln}\": not a year, make and model." for ln in bad]
    for ln, row in noted:
        above = None
        if row:
            key = (_norm(_tidy_make(row[1], known_names)), row[2])
            above = (notes.setdefault(key, {}), [row[0]])
        _add_note(ln, above, warnings)
    out = []
    for make_key, mk in makes.items():
        models = [{"model": name, "years": sorted(ys), "notes": notes.get((make_key, name), {})} for name, ys in mk["models"].items()]
        models.sort(key=lambda m: m["model"].lower())
        out.append({"make": mk["make"], "models": models})
    return {"makes": out, "warnings": warnings[:50]}


# One line per model-year with its serial number:   "2010 CF8 GREEN (S2010CFH1EUSG) - Piston And Crankshaft"
_SERIAL_LINE = re.compile(r"^(?P<year>(?:19|20)\d{2})\s+(?P<model>.+?)\s*\((?P<serial>(?=[A-Z0-9]*\d)[A-Z0-9]{8,20})\)(?:\s*[-\u2013\u2014].*)?$", re.I)


def _parse_serial_paste(lines: list[str], known: set[str], known_names: dict[str, str]) -> Optional[dict]:
    """Parse the serial number format, under a line with the make. Returns None when the text is not in that format."""
    hits = [_SERIAL_LINE.match(ln) for ln in lines]
    if not any(hits) or sum(1 for h in hits if h) * 2 < sum(1 for ln in lines if not _APPLICATION_LINE.match(ln)) - 3:   # a few heading lines are fine
        return None
    make = None
    makes: dict[str, dict] = {}
    warnings: list[str] = []
    last = None
    for ln, h in zip(lines, hits):
        if _APPLICATION_LINE.match(ln):
            _add_note(ln, last, warnings)
            continue
        last = None
        if not h:
            key = _norm(_ALIASES.get(ln.lower(), ln))
            if key in known:
                make = _tidy_make(known_names.get(key, ln), known_names)
            else:
                warnings.append(f"Ignored \"{ln}\".")
            continue
        if not make:
            warnings.append(f"Ignored \"{ln}\": put the make on its own line above it.")
            continue
        mk = makes.setdefault(_norm(make), {"make": make, "models": {}})
        name, year, serial = h.group("model").strip(), int(h.group("year")), h.group("serial").upper()
        mo = mk["models"].setdefault(_norm(name), {"model": name, "years": set(), "serials": {}, "notes": {}})
        mo["years"].add(year)
        last = (mo["notes"], [year])
        if mo["serials"].setdefault(year, serial) != serial:
            warnings.append(f"{year} {name} is listed with two serial numbers; {mo['serials'][year]} is used, not {serial}.")
    out = [{"make": mk["make"], "models": [{**m, "years": sorted(m["years"])} for m in mk["models"].values()]}
           for mk in makes.values()]
    return {"makes": out, "warnings": warnings[:50]}


# A make line, a year line, then model lines, each optionally followed by "Application: Front".
_APPLICATION_LINE = re.compile(r"^application(?:\s+note)?\s*:\s*(.*)$", re.I)


def _parse_application_paste(lines: list[str], known: set[str], known_names: dict[str, str]) -> Optional[dict]:
    """Parse the format with application notes. Returns None when the text has no "Application:" line."""
    if not any(_APPLICATION_LINE.match(ln) for ln in lines):
        return None
    makes: dict[str, dict] = {}
    warnings: list[str] = []
    make = year = last = None
    for ln in lines:
        hit = _APPLICATION_LINE.match(ln)
        key = _norm(_ALIASES.get(ln.lower(), ln))
        if hit:
            note = " ".join(hit.group(1).split())[:200]
            if last is None:
                warnings.append(f"Ignored \"{ln}\": there is no model above it.")
            elif note:
                have = last[0]["notes"].setdefault(last[1], [])
                if note not in have:
                    have.append(note)
        elif _is_year_line(ln) is not None:
            year, last = _is_year_line(ln), None
        elif key in known or make is None:
            make, year, last = _tidy_make(known_names.get(key, ln), known_names), None, None
        elif year is None:
            warnings.append(f"Ignored \"{ln}\": there is no year above it.")
        else:
            mk = makes.setdefault(_norm(make), {"make": make, "models": {}})
            mo = mk["models"].setdefault(_norm(ln), {"model": ln, "years": set(), "notes": {}})
            mo["years"].add(year)
            last = (mo, year)
    out = [{"make": mk["make"], "models": [{**m, "years": sorted(m["years"])} for m in mk["models"].values()]}
           for mk in makes.values()]
    return {"makes": out, "warnings": warnings[:50]}


def parse_fitment_paste(text: str, extra_makes: Optional[list[str]] = None) -> dict:
    """
    Parse copied fitment text shaped like:   Make / year / model / model / year / model ... / Make / year ...
    or one line per model with its year range:   HONDA Rancher 420 4x4 EPS 2020 - 2024
    or a table with one row per year:   2006 <tab> Yamaha <tab> Blaster 200
    A line is a MAKE when the next line is a year and either its name is a known make, or it is the first line,
    or the year jumps back up (years run newest to oldest inside a make, so the next make restarts higher; a repeated year doesn't count).
    Returns {"makes": [{"make", "models": [{"model", "years": [..]}]}], "warnings": [..]}.
    """
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in (text or "").replace("\t", "\n").splitlines()]
    lines = [ln for ln in lines if ln]
    # "Note: Built After & Before 9/16" style lines are annotations on the model above, never models or makes.
    lines = [ln for ln in lines if not re.match(r"(?i)^notes?\s*[:\-]", ln)]
    known = {_norm(m) for m in KNOWN_MAKES} | {_norm(m) for m in (extra_makes or [])}
    known.discard("")
    known_names = {_norm(m): m for m in list(KNOWN_MAKES) + list(extra_makes or [])}
    by_serial = _parse_serial_paste(lines, known, known_names)
    if by_serial is not None:
        return by_serial
    by_table = _parse_table_paste(text, known, known_names)  # from the raw text: its tabs separate the columns
    if by_table is not None:
        return by_table
    by_range = _parse_range_paste(lines, known, known_names)
    if by_range is not None:
        return by_range
    by_application = _parse_application_paste(lines, known, known_names)
    if by_application is not None:
        return by_application
    years_at = [_is_year_line(ln) for ln in lines]
    # direction of the years inside a make: newest first (the usual) or oldest first
    down = up = 0
    for i in range(len(lines)):
        if years_at[i] is None:
            continue
        j = next((k for k in range(i + 1, len(lines)) if years_at[k] is not None), None)
        if j is None:
            break
        if years_at[j] < years_at[i]:
            down += 1
        elif years_at[j] > years_at[i]:
            up += 1
    newest_first = down >= up

    makes: dict[str, dict] = {}
    order: list[str] = []
    warnings: list[str] = []
    cur_make: Optional[str] = None
    cur_year: Optional[int] = None
    for i, ln in enumerate(lines):
        y = years_at[i]
        if y is not None:
            cur_year = y
            continue
        nxt = years_at[i + 1] if i + 1 < len(lines) else None
        is_make = False
        if nxt is not None:
            if _norm(ln) in known or cur_make is None or cur_year is None:
                is_make = True
            elif newest_first and nxt > cur_year:  # the SAME year again is just another model in that year
                is_make = True
            elif not newest_first and nxt < cur_year:
                is_make = True
        if is_make:
            cur_make, cur_year = ln, None
            if cur_make not in makes:
                makes[cur_make] = {"make": cur_make, "models": {}}
                order.append(cur_make)
            continue
        if cur_make is None or cur_year is None:
            warnings.append(f"Ignored \"{ln}\": no make and year above it.")
            continue
        makes[cur_make]["models"].setdefault(ln, set()).add(cur_year)
    out = []
    for mk in order:
        models = [{"model": name, "years": sorted(ys)} for name, ys in makes[mk]["models"].items()]
        models.sort(key=lambda m: m["model"].lower())
        out.append({"make": mk, "models": models})
    return {"makes": out, "warnings": warnings[:50]}
