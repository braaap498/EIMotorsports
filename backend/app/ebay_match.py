"""
Matching one of OUR machine names to eBay's model names. No database and no app imports, so it can be tested alone.

Our names carry things eBay keeps elsewhere, and eBay words the model differently:

  ours: "850 RMK KHAOS Matryx 155 2.75in."        eBay: Model "RMK KHAOS MATRYX 850", Submodel "155in"
  ours: "Patriot 9R SwitchBack Assault 146 - X"    eBay: Model "...", Submodel "146in"

  * A TRACK LENGTH (121-174, from the third word on, or the second after a name with a digit in it such as "M7") and the LUG HEIGHT that follows it ("2.75in.", "3in") are not part of the model:
    eBay lists them as the Submodel ("146in", "155in", "163 3in", "165 2.75in"). parse_track() takes them out of the name.
  * eBay may put the words in another order ("850 RMK KHAOS" is "RMK KHAOS MATRYX 850" there). place_model() finds the eBay model
    whose words are ALL in our name, in any order (MX Z = MXZ), as well as the older "our name starts with eBay's name" rule.
  * When nothing fits, closest_models() names the eBay models that share the most with ours, so a naming mismatch can be told
    from data eBay really does not have.
"""
import difflib
import re
from typing import NamedTuple, Optional

TRACK_MIN, TRACK_MAX = 121, 174           # 120 is an engine size (Polaris 120 XC SP), not a track
_LUG = re.compile(r"^(\d(?:\.\d{1,2})?)\s*(in|\")?\.?$", re.I)


def nk(s: str) -> str:
    """Compare names without caring about case, spaces, dashes or dots (the same rule as ebay_vocab.nk)."""
    return re.sub(r"[^A-Z0-9]", "", (s or "").upper())


class Track(NamedTuple):
    base: str                  # the name without its track length and lug height
    track: Optional[str]       # "155"
    lug: Optional[str]         # "2.75in"
    subs: list                 # eBay Submodel spellings to try, most specific first: ["155 2.75in", "155in 2.75in", "155in", "155"]


def _tidy(words: list) -> str:
    s = " ".join(words)
    s = re.sub(r"(?:\s+[-–—/,]+)+\s*$", "", s)           # a dash left at the end
    s = re.sub(r"\s+[-–—]\s+[-–—]\s+", " - ", s)          # two dashes left side by side
    return " ".join(s.split())


def sub_candidates(track: Optional[str], lug: Optional[str]) -> list:
    """Submodel spellings to try for a track length. The lug height is NOT one of them: it goes in the description, not in the rows."""
    if not track:
        return []
    return [f"{track}in", track]


def parse_track(model: str) -> Track:
    """Take the track length and lug height out of one of our model names.
    "850 RMK KHAOS AXYS 155 2.75in." -> base "850 RMK KHAOS AXYS", track "155", lug "2.75in"."""
    words = " ".join(str(model or "").split()).split(" ")
    words = [w for w in words if w]
    keep: list = []
    track = lug = None
    i = 0
    while i < len(words):
        w = words[i]
        wc = w.strip(".,()")                                  # "(153)" is a track length too
        # from the third word on; or the second word when the first has a digit in it ("M7 153", "M8 153 Limited"), never "SX 150"
        early = i >= 2 or (i == 1 and any(c.isdigit() for c in words[0]))
        tm = re.fullmatch(r"(\d{3})(?:in|ln)?", wc, re.I)
        if track is None and early and tm and TRACK_MIN <= int(tm.group(1)) <= TRACK_MAX:
            track = tm.group(1)
            if i + 1 < len(words):
                m = _LUG.match(words[i + 1])
                # a lug height is written with "in" / a quote mark or with a decimal point: a bare 3 stays in the name
                if m and 1 <= float(m.group(1)) <= 3.5 and (m.group(2) or "." in m.group(1)):
                    lug = f"{m.group(1)}in"
                    i += 1
            i += 1
            continue
        keep.append(w)
        i += 1
    return Track(_tidy(keep), track, lug, sub_candidates(track, lug))


class Placement(NamedTuple):
    model: str                 # eBay's spelling of the model
    exact: bool                # kept for callers that expect it: always False here (a name eBay lists exactly is found elsewhere)
    trim: str                  # what is left of our name after eBay's model, without track length or lug height ("AXYS", "Limited")
    track: Optional[str]
    lug: Optional[str]
    subs: list                 # Submodel spellings to try for the track length
    how: str                   # "prefix" (our name starts with eBay's) or "words" (all eBay's words are in ours, any order)


_NOISE = {"ETEC", "4TEC", "HO", "ACE", "LE", "SE", "EFI", "CFI", "SDI", "ES", "LTD", "LIMITED", "EDITION"}   # engine and trim words eBay leaves out of a model name
_ETEC = re.compile(r"^[E4]-TEC$", re.I)
_EDITION = re.compile(r"\b(?:Ltd|Limited)\.?\s+Edition(?:\s+\d+)?\b\.?", re.I)           # "Limited Edition 275": a run of the same machine, not a model of its own


def _parts(name: str) -> list:
    """[(word_index, text, normalised)] for each piece of a name. A dash or slash splits a word (PRO-RMK = PRO + RMK), except in E-TEC / 4-TEC."""
    out = []
    for wi, w in enumerate(name.split()):
        pieces = [w] if _ETEC.match(w) else [p for p in re.split(r"[-/]", w) if p]
        for p in pieces:
            n = nk(p)
            if n:
                out.append((wi, p, n))
    return out


def _tokens(name: str) -> list:
    return [n for _, _, n in _parts(name)]


def _word_pool(tokens: list) -> set:
    """Our words, and every pair of neighbours joined (MX + Z = MXZ, M + 10 = M10)."""
    return set(tokens) | {a + b for a, b in zip(tokens, tokens[1:])}


def _trim_after_prefix(model: str, parent: str) -> str:
    need, seen, i = len(nk(parent)), 0, 0
    while i < len(model) and seen < need:
        if nk(model[i]):
            seen += 1
        i += 1
    # The names are compared without spaces, so eBay's "GSX 550F" is a "prefix" of our "GSX 550 Fan" (GSX550F + AN). When the cut falls
    # in the middle of one of our words and the consumed part of that word is shorter than eBay's last word, eBay's word was built from
    # two of ours: the whole word we cut into ("Fan") is the trim, never "an".
    if i < len(model) and nk(model[i]):
        j = i
        while j > 0 and not model[j - 1].isspace():
            j -= 1
        words = parent.split()
        last = nk(words[-1]) if words else ""
        if not nk(model[j:i]).endswith(last):
            i = j
    return model[i:].strip(" -,/")


def _trim_after_words(base: str, ebay_model: str) -> str:
    parts = _parts(base)
    used = [False] * len(parts)
    for t in _tokens(ebay_model):
        for i, (_, _, n) in enumerate(parts):
            if not used[i] and n == t:
                used[i] = True
                break
        else:                                              # the word was made from two of ours (MX + Z = MXZ)
            for i in range(len(parts) - 1):
                if not used[i] and not used[i + 1] and parts[i][2] + parts[i + 1][2] == t:
                    used[i] = used[i + 1] = True
                    break
    left: dict = {}
    for (wi, text_, _), u in zip(parts, used):
        if not u:
            left.setdefault(wi, []).append(text_)
    return _tidy(["-".join(v) for _, v in sorted(left.items())]).strip(" -,/")


def place_model(ours: str, ebay_models: list) -> Optional[Placement]:
    """The eBay model that our machine belongs under, or None. The eBay model must be made of words that are all in our name (any order,
    dashes ignored: PRO-RMK = PRO RMK) and cover at least half of our name, not counting engine and trim words such as E-TEC, HO, ACE, LE
    (so a short eBay model such as \"RMK\" does not swallow every RMK, but \"Renegade 600\" can take \"Renegade Adrenaline E-TEC 600 HO\")."""
    t = parse_track(ours)
    base = _tidy(_EDITION.sub(" ", t.base).split())       # "Limited Edition 275" never makes a draft of its own
    mine = nk(base)
    if not mine:
        return None
    mine_tokens = _tokens(base)
    pool = _word_pool(mine_tokens)
    firsts = {mine_tokens[0]} | ({mine_tokens[0] + mine_tokens[1]} if len(mine_tokens) > 1 else set())   # the line name of the machine (MX Z -> MXZ)
    best: Optional[tuple] = None                          # (starts like ours, length, is_prefix, model)
    for x in ebay_models:
        nx = nk(x)
        if len(nx) < 2 or (len(nx) == 2 and not (any(c.isdigit() for c in nx) and any(c.isalpha() for c in nx))):     # M6, F8 are real models
            continue
        cand = None
        tx = _tokens(x)
        if len(mine) > len(nx) and mine.startswith(nx) and not (nx[-1].isdigit() and mine[len(nx)].isdigit()):   # GSX 6000 is not a GSX 600
            cand = (1, len(nx), 1)
        elif tx and not nx.isdigit() and all(w in pool for w in tx):
            keep = set(tx)
            denom = sum(len(w) for w in mine_tokens if w not in _NOISE or w in keep) or len(mine)
            # an eBay model of two or more words that are all in our name is a sure sign (Indy 650 in 650 INDY Adventure); a single word
            # has to cover half of what is left, so that "RMK" does not swallow every RMK
            if len(tx) >= 2 or sum(len(w) for w in tx) / denom >= 0.5:
                cand = (1 if firsts & set(tx) else 0, len(nx), 0)
        if cand and (best is None or cand > best[:3]):
            best = (*cand, x)
    if not best:
        return None
    x = best[3]
    prefix = bool(best[2])
    trim = _trim_after_prefix(base, x) if prefix else _trim_after_words(base, x)
    if nk(trim) == nk(x):                                  # nothing left but the model itself
        trim = ""
    subs = list(t.subs)
    if t.track and trim:                                   # eBay may carry the trim in the Submodel: "Escape IFS 146in"
        subs = [f"{trim} {t.track}in"] + subs
    return Placement(x, False, trim, t.track, t.lug, subs, "prefix" if prefix else "words")


def closest_models(ours: str, ebay_models: list, n: int = 4) -> list:
    """The eBay model names that share the most words with ours (best first). For notes only."""
    base = parse_track(ours).base
    mine = _tokens(base)
    if not mine:
        return []
    mine_pool = _word_pool(mine)
    scored = []
    for x in ebay_models:
        tx = _tokens(x)
        if not tx:
            continue
        hits = sum(1 for w in tx if w in mine_pool)        # eBay's words that are in our name (MX + Z counts as MXZ)
        score = hits / (len(tx) + len(mine) - hits)
        if hits == 0:
            score = difflib.SequenceMatcher(None, nk(base), nk(x)).ratio() * 0.5
        scored.append((score, x))
    scored.sort(key=lambda s: (-s[0], len(s[1]), s[1].lower()))
    return [x for sc, x in scored[:n] if sc >= 0.15]
