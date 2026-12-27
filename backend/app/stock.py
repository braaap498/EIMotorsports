"""
Stock rules shared by the storefront (checkout, cart, product page) and the warehouse screens.

THE THREE NUMBERS
  quantity_on_hand   what is physically on the shelf. Only a committed pick, a receive, a manual
                     adjustment or an order cancellation changes it.
  set aside          parts promised to orders (table stock_reservations):
                       'hold'      a customer is in checkout; it expires by itself (CHECKOUT_MINUTES)
                       'reserved'  the order is paid and waiting to be picked
  available          quantity_on_hand minus everything set aside, never below 0. This is the only
                     number customers ever see. They never see a negative or an "oversold" message,
                     just in stock / only N left / sold out (or Backordered when on_order is set).

Every change to a product's reservations happens while that product's row is locked
(select ... for update, always in id order), so two checkouts can never both take the last unit.
"""
import logging

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

log = logging.getLogger(__name__)

# Stripe refuses a checkout session that lasts under 30 minutes, so the hold is a little longer.
CHECKOUT_MINUTES = 32
# The hold row outlives the Stripe session slightly, so a payment that lands in the last seconds
# (webhooks can arrive late) still finds its parts set aside.
HOLD_GRACE_MINUTES = 5


def _live(alias: str = "r") -> str:
    """A reservation that currently counts: paid, or a checkout hold that has not expired."""
    return f"({alias}.status = 'reserved' or ({alias}.status = 'hold' and {alias}.expires_at > now()))"


def direct_set_aside_sql(p: str = "p") -> str:
    """SQL: units of product `p` itself on paid orders or open checkouts (not counting kits it is a part of)."""
    return (
        "coalesce((select sum(r.quantity) from stock_reservations r "
        f"where r.product_id = {p}.id and {_live('r')}), 0)"
    )


def kit_demand_sql(p: str = "p", paid_only: bool = False) -> str:
    """SQL: units of single-part product `p` promised through KIT orders: for each reserved kit, each part it needs that `p` is.
    When several of our products are that same part, the one with the most free stock carries it (the one a pick takes from first).
    0 for kits and for products that are not a distributor part."""
    live = "dr.status = 'reserved'" if paid_only else _live("dr")
    return (
        "coalesce((select sum(cast(ceil(cast(dem.pieces as numeric) / greatest(coalesce(mine.quantity, 1), 1)) as integer)) "
        "from product_kit_parts mine cross join lateral ("
        "  select dr.id, sum(dr.quantity * greatest(coalesce(dk.quantity, 1), 1)) as pieces "
        "  from stock_reservations dr join product_kit_parts dk on dk.product_id = dr.product_id "
        f"  where {live} and {same_part_sql('dk', 'mine')} "
        "    and (select count(*) from product_kit_parts dn where dn.product_id = dr.product_id) >= 2 "
        f"    and {p}.id = (select dc.product_id from product_kit_parts dc join products dcp on dcp.id = dc.product_id "
        f"      where {same_part_sql('dk', 'dc')} and dc.product_id <> dr.product_id "
        "        and (select count(*) from product_kit_parts dn2 where dn2.product_id = dc.product_id) = 1 "
        f"      order by coalesce(dcp.quantity_on_hand, 0) - {direct_set_aside_sql('dcp')} desc, dcp.id limit 1) "
        "  group by dr.id) dem "
        f"where mine.product_id = {p}.id "
        f"  and (select count(*) from product_kit_parts dn3 where dn3.product_id = {p}.id) = 1), 0)"
    )


def set_aside_sql(p: str = "p") -> str:
    """SQL: units of product `p` promised to paid orders or open checkouts, on its own or as a part of a kit."""
    return f"({direct_set_aside_sql(p)} + {kit_demand_sql(p)})"


def reserved_paid_sql(p: str = "p") -> str:
    """SQL: units of product `p` promised to PAID orders that have not been picked yet, on its own or in a kit."""
    return (
        "(coalesce((select sum(r.quantity) from stock_reservations r "
        f"where r.product_id = {p}.id and r.status = 'reserved'), 0) + {kit_demand_sql(p, paid_only=True)})"
    )


def same_part_sql(k: str = "k", k2: str = "k2") -> str:
    """SQL: true when distributor part line `k2` is the same distributor part as line `k`. A catalog part is the same when both
    point at the same catalog item. A part with no catalog item (typed in, or saved in a distributor's saved parts) is the same
    when it is the same distributor and the vendor part # matches, ignoring case, spaces and dashes."""
    norm = "regexp_replace(upper({}.part_number), '[^A-Z0-9]', '', 'g')"
    return (
        f"(({k}.supplier_item_id is not null and {k2}.supplier_item_id = {k}.supplier_item_id) "
        f"or ({k}.supplier_item_id is null and {k2}.supplier_item_id is null and {k2}.distributor_id = {k}.distributor_id "
        f"and {norm.format(k)} <> '' and {norm.format(k2)} = {norm.format(k)}))"
    )


def _alt_units_sql(k: str, p: str, excl: str | None = None, aside=None) -> str:
    """SQL (a subquery body, one row): pieces of kit line `k`'s part that its approved ALTERNATIVES (table part_alternatives) add to our shelf.
    Alternatives are between single-part products and work both ways. part_alternatives.qty_ratio = units of B used per unit of A, so
    when the matching product is A one free B covers 1/ratio of it, and when it is B one free A covers `ratio` of it.
    Each alternative product is counted ONCE per line (its stock can only be used once), however many stock products list it.
    `excl` is the SQL for the kit's own id (default `{p}.id`)."""
    excl = excl or f"{p}.id"
    aside = aside or set_aside_sql
    return (
        "select coalesce(sum(x.units), 0) as units from ("
        "select p3.id, max(greatest(0, coalesce(p3.quantity_on_hand, 0) - " + aside("p3") + ") "
        "  * (case when pa.product_a = p2.id then 1.0 / greatest(pa.qty_ratio, 0.0001) else pa.qty_ratio end) "
        "  * (select max(greatest(coalesce(k5.quantity, 1), 1)) from product_kit_parts k5 where k5.product_id = p3.id)) as units "
        "from product_kit_parts k2 join products p2 on p2.id = k2.product_id "
        "join part_alternatives pa on (pa.product_a = p2.id or pa.product_b = p2.id) "
        "join products p3 on p3.id = (case when pa.product_a = p2.id then pa.product_b else pa.product_a end) "
        f"where {same_part_sql(k, 'k2')} "
        f"  and p2.id <> {excl} and p3.id <> {excl} "
        "  and (select count(*) from product_kit_parts k3 where k3.product_id = p2.id) = 1 "
        "  and (select count(*) from product_kit_parts k4 where k4.product_id = p3.id) = 1 "
        # not allowed (so never counted): a pair that is not a straight piece-for-piece swap (qty_ratio 1)
        "  and pa.qty_ratio = 1 "
        "group by p3.id) x"
    )


def kit_shelf_sql(p: str = "p", free: bool = False, extra: str = "0") -> str:
    """SQL: how many complete kits OUR OWN shelf can make for a kit (a product with two or more distributor parts). The number saved
    on the kit itself is NOT used. For each distributor part, the pieces on our shelf are counted from our own SINGLE-part products
    that are that same distributor part (their available count x pieces per product); the part with the fewest kits decides.
    A part that no single-part product of ours matches counts as 0.
    free=False is what is on the shelf for this kit (parts sold on their own are gone; parts waiting for kit orders still count);
    free=True also takes off the parts promised to any kit order."""
    aside = set_aside_sql if free else direct_set_aside_sql
    return (
        "(select coalesce(min(cast(floor(cast(coalesce(sh.units, 0) + coalesce(alt.units, 0) + " + extra + " as numeric) / greatest(coalesce(k.quantity, 1), 1)) as integer)), 0) "
        "from product_kit_parts k "
        "left join lateral ("
        "  select sum(greatest(0, coalesce(p2.quantity_on_hand, 0) - " + aside("p2") + ") * greatest(coalesce(k2.quantity, 1), 1)) as units "
        "  from product_kit_parts k2 join products p2 on p2.id = k2.product_id "
        f"  where {same_part_sql('k', 'k2')} "
        f"    and p2.id <> {p}.id "
        "    and (select count(*) from product_kit_parts k3 where k3.product_id = p2.id) = 1"
        ") sh on true "
        "left join lateral (" + _alt_units_sql("k", p, aside=aside) + ") alt on true "
        f"where k.product_id = {p}.id)"
    )


def total_sql(p: str = "p") -> str:
    """SQL: how many of product `p` there really are to be had: our shelf plus the distributor's stock, with no safety margin.
    A kit is counted part by part (our pieces + the distributor's pieces), then the scarcest part decides."""
    item = "(coalesce(si.qty_indiana, 0) + coalesce(si.qty_nevada, 0) + coalesce(si.qty_other, 0))"
    on_line = f"coalesce((select {item} from supplier_items si where si.id = k.supplier_item_id and si.active), 0)"
    single = (
        f"coalesce({p}.quantity_on_hand, 0) + coalesce((select cast(floor(cast({item} as numeric) / greatest(coalesce(k.quantity, 1), 1)) as integer) "
        f"from product_kit_parts k join supplier_items si on si.id = k.supplier_item_id and si.active where k.product_id = {p}.id limit 1), 0)"
    )
    return f"(case when {_is_kit_sql(p)} then {kit_shelf_sql(p, extra=on_line)} else {single} end)"


def _is_kit_sql(p: str = "p") -> str:
    return f"(select count(*) from product_kit_parts kk where kk.product_id = {p}.id) >= 2"


def shelf_sql(p: str = "p") -> str:
    """SQL: what is on OUR shelf for product `p`: its saved quantity, or for a kit the kits our single-part products can make."""
    return f"(case when {_is_kit_sql(p)} then {kit_shelf_sql(p)} else coalesce({p}.quantity_on_hand, 0) end)"


def available_sql(p: str = "p") -> str:
    """SQL: what customers can still buy from our shelf. Never negative. For a kit this comes from the single-part products that
    make it up (kit_shelf_sql), not from the number saved on the kit."""
    # a kit: what its own shelf count leaves after its own orders, and never more than its parts can still make
    kit = f"least({kit_shelf_sql(p)} - {direct_set_aside_sql(p)}, {kit_shelf_sql(p, free=True)})"
    single = f"coalesce({p}.quantity_on_hand, 0) - {set_aside_sql(p)}"
    return f"greatest(0, case when {_is_kit_sql(p)} then {kit} else {single} end)"


def lock_products(db: Session, ids) -> dict:
    """Lock these product rows (in id order, so two people can't deadlock). Returns {id: row}."""
    ids = sorted({int(i) for i in ids})
    if not ids:
        return {}
    rows = db.execute(
        text(
            "select id, sku_display as sku, quantity_on_hand from products "
            "where id = any(cast(:ids as bigint[])) order by id for update"
        ),
        {"ids": ids},
    ).all()
    return {r.id: r for r in rows}


def allocate_pieces(need: int, cands: list) -> list:
    """Pure helper. cands = [(product id, pieces per unit, units on hand, units free)] best first; returns [(product id, units to take)].
    Takes as many whole units as needed (rounded up when a unit holds several pieces), never more than a product has on hand."""
    out, left = [], int(need)
    for pid, per, onhand, _free in cands:
        if left <= 0:
            break
        take = min(-(-left // max(int(per), 1)), max(int(onhand), 0))
        if take > 0:
            out.append((pid, take))
            left -= take * max(int(per), 1)
    return out


def take_kit_components(db: Session, kit_id: int, units: int, ref: str, by: str, substitutions: dict | None = None) -> list:
    """A kit was picked: its parts leave the shelf. A kit has no stock of its own (kit_shelf_sql works its count out from the single-part
    products that ARE each of its distributor parts), so the parts it used come off THOSE products: for every part line, units x its quantity
    in pieces, taken from the matching single-part products (most free stock first), each logged in the inventory history. Then the eBay
    and Amazon quantities of those products, and of every other product that uses the same parts, are queued so they show what is left.
    `substitutions` maps a kit part line id to the id of an approved ALTERNATIVE product: for that line the stock comes off the alternative
    (units x line quantity x the pair's qty_ratio, logged as "alternative used for ...") and the original is left unchanged. The caller must
    validate the substitutions first (alternatives.validate_substitutions); a line whose alternative is not approved is skipped, never swapped back.
    Does nothing for a product that is not a kit. Never raises: a problem here is logged and must not undo the pick. Does not commit.
    Returns the ids of the products that gave up stock."""
    touched: list = []
    try:
        if int(units) <= 0:
            return touched
        with db.begin_nested():
            lines = db.execute(
                text("select id, greatest(coalesce(quantity, 1), 1) as qty from product_kit_parts where product_id = :k order by sort_order, id"),
                {"k": kit_id},
            ).all()
            if len(lines) < 2:
                return touched
            kit_sku = db.execute(text("select sku_display from products where id = :k"), {"k": kit_id}).scalar() or f"#{kit_id}"
            related: set = set()
            subs: dict = {}
            for a, b in (substitutions or {}).items():
                if isinstance(b, dict):  # a SPLIT: b = {"alt": product id, "units": PIECES of this kit piece that come off the alternative}; the rest come off the original
                    subs[int(a)] = (int(b["alt"]), b)
                else:  # a whole swap: every unit of the line comes off the alternative
                    subs[int(a)] = (int(b), None)
            for ln in lines:
                if ln.id in subs:
                    alt, spec = subs[ln.id]
                    line_total = int(ln.qty) * int(units)  # pieces of this kit piece needed for the kits being picked
                    alt_units = line_total if spec is None else max(0, min(int(spec.get("units", line_total)), line_total))  # pieces that come off the alternative
                    if spec is not None:
                        spec["units"] = int(spec.get("units", line_total)) - alt_units  # used up across order lines, so a split is never applied twice
                    if alt_units > 0:
                        orig_sku = db.execute(
                            text(
                                "select string_agg(distinct p2.sku_display, ', ') from product_kit_parts k join product_kit_parts k2 on "
                                + same_part_sql("k", "k2")
                                + " join products p2 on p2.id = k2.product_id where k.id = :kl "
                                "and (select count(*) from product_kit_parts k3 where k3.product_id = p2.id) = 1"
                            ),
                            {"kl": ln.id},
                        ).scalar() or f"kit line {ln.id}"
                        ratio = db.execute(
                            text(
                                "select pa.qty_ratio, pa.product_a = p2.id as a_is_orig "
                                "from product_kit_parts k join product_kit_parts k2 on " + same_part_sql("k", "k2") + " "
                                "join products p2 on p2.id = k2.product_id "
                                "join part_alternatives pa on (pa.product_a = p2.id and pa.product_b = :alt) or (pa.product_b = p2.id and pa.product_a = :alt) "
                                "where k.id = :kl and (select count(*) from product_kit_parts k3 where k3.product_id = p2.id) = 1 limit 1"
                            ),
                            {"kl": ln.id, "alt": alt},
                        ).first()
                        if ratio is None:
                            log.error("substitution not approved: kit %s line %s -> product %s; skipped", kit_id, ln.id, alt)
                            continue
                        # a_is_orig: one original unit = qty_ratio alternative units; the other way round it is the inverse
                        r = float(ratio.qty_ratio) if ratio.a_is_orig else 1.0 / max(float(ratio.qty_ratio), 0.0001)
                        per = int(db.execute(text("select max(greatest(coalesce(quantity, 1), 1)) from product_kit_parts where product_id = :p"), {"p": alt}).scalar() or 1)  # pieces one alternative product holds
                        need_alt = max(1, -(-int(round(alt_units * r * 1000 / per)) // 1000))
                        locked_alt = lock_products(db, [alt])
                        before = int(locked_alt[alt].quantity_on_hand or 0) if alt in locked_alt else 0
                        take = min(need_alt, max(before, 0))
                        if take > 0:  # (no 'continue' here: in a split the rest of the line still comes off the original)
                            after = db.execute(
                                text("update products set quantity_on_hand = greatest(0, coalesce(quantity_on_hand, 0) - :t), updated_at = now() where id = :id returning quantity_on_hand"),
                                {"t": take, "id": alt},
                            ).scalar()
                            if after != before:
                                db.execute(
                                    text(
                                        "insert into inventory_transactions (product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                                        "values (:p, 'Adjustment', :d, :ref, :by)"
                                    ),
                                    {"p": alt, "d": after - before, "ref": f"Alternative used for {orig_sku} in kit {kit_sku}, picked for order {ref}", "by": by},
                                )
                                try:
                                    from app.ebay_sales import lower_hold_marks

                                    lower_hold_marks(db, alt)
                                except Exception:
                                    pass
                                touched.append(alt)
                                related.add(alt)
                    line_pieces = line_total - alt_units  # pieces that still come off the original part (0 for a whole swap)
                    if line_pieces <= 0:
                        continue
                else:
                    line_pieces = int(ln.qty) * int(units)
                found = db.execute(
                    text(
                        "select distinct k2.product_id as id, greatest(coalesce(k2.quantity, 1), 1) as per, "
                        "(select count(*) from product_kit_parts k3 where k3.product_id = k2.product_id) as n "
                        "from product_kit_parts k join product_kit_parts k2 on " + same_part_sql("k", "k2") + " "
                        "where k.id = :kl and k2.product_id <> :kit"
                    ),
                    {"kl": ln.id, "kit": kit_id},
                ).all()
                related.update(r.id for r in found)
                singles = {r.id: int(r.per) for r in found if int(r.n) == 1}  # the products that ARE this part
                if not singles:
                    continue
                locked = lock_products(db, singles)  # row locks in id order; quantities read AFTER the lock
                aside = {
                    r.id: int(r.aside)
                    for r in db.execute(
                        text(f"select p.id, {direct_set_aside_sql('p')} as aside from products p where p.id = any(cast(:i as bigint[]))"),
                        {"i": sorted(singles)},
                    ).all()
                }
                cands = sorted(
                    ((pid, singles[pid], int(locked[pid].quantity_on_hand or 0), int(locked[pid].quantity_on_hand or 0) - aside.get(pid, 0)) for pid in singles if pid in locked),
                    key=lambda c: (-c[3], c[0]),
                )
                for pid, take in allocate_pieces(line_pieces, cands):
                    before = int(locked[pid].quantity_on_hand or 0)
                    after = db.execute(
                        text("update products set quantity_on_hand = greatest(0, coalesce(quantity_on_hand, 0) - :t), updated_at = now() where id = :id returning quantity_on_hand"),
                        {"t": take, "id": pid},
                    ).scalar()
                    if after != before:
                        db.execute(
                            text(
                                "insert into inventory_transactions (product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                                "values (:p, 'Adjustment', :d, :ref, :by)"
                            ),
                            {"p": pid, "d": after - before, "ref": f"Used in kit {kit_sku}, picked for order {ref}", "by": by},
                        )
                        try:
                            from app.ebay_sales import lower_hold_marks  # late import: ebay_sales imports this module

                            lower_hold_marks(db, pid)
                        except Exception:
                            pass
                        touched.append(pid)
            related.update(touched)
        if touched:
            try:
                from app.ebay_sales import queue_stock_push

                queue_stock_push(db, sorted(related))  # their listings must show what is left
            except Exception:
                log.exception("could not queue eBay quantity updates after a kit was picked")
            try:
                from app.amazon_listings import enqueue_product as amazon_enqueue

                for pid in sorted(related):
                    with db.begin_nested():
                        amazon_enqueue(db, pid)
            except Exception:
                log.exception("could not queue Amazon quantity updates after a kit was picked")
    except Exception:
        log.exception("could not take a picked kit's parts off the shelf (kit %s)", kit_id)
        return []
    return touched


def alt_share(spec: dict | None, take: int) -> int:
    """How many of `take` units of an ordered SINGLE part come off its approved alternative. `spec` = {"alt": product id, "units": n} from the
    pick line; n is used up across order lines, so a swap is never applied twice. 0 when the line has no swap."""
    if not spec or int(take) <= 0:
        return 0
    n = max(0, min(int(spec.get("units") or 0), int(take)))
    spec["units"] = int(spec.get("units") or 0) - n
    return n


def take_alternative_units(db: Session, orig_id: int, alt_id: int, units: int, ref: str, by: str) -> tuple[int, int | None]:
    """A single-part sale line was filled from an approved ALTERNATIVE: `units` of the ORDERED part (orig_id) are covered by alt_id, so the
    stock comes off the alternative (logged as "alternative used for ...") and the original's shelf count is left alone. The pieces are
    converted like a kit swap: units x pieces per unit of the original / pieces per unit of the alternative, rounded up. The caller validates
    first (alternatives.validate_single_swap). Raises 400 for a pair that is not approved. Does not commit.
    Returns (alternative units taken, id of the inventory transaction that logged it or None)."""
    ok = db.execute(
        text("select 1 from part_alternatives where (product_a = :a and product_b = :b) or (product_a = :b and product_b = :a)"),
        {"a": orig_id, "b": alt_id},
    ).first()
    if not ok:
        raise HTTPException(400, "That part is not an approved alternative for the part on the order.")
    per_sql = "select max(greatest(coalesce(quantity, 1), 1)) from product_kit_parts where product_id = :p"
    per_o = int(db.execute(text(per_sql), {"p": orig_id}).scalar() or 1)
    per_a = int(db.execute(text(per_sql), {"p": alt_id}).scalar() or 1)
    need = max(1, -(-int(units) * per_o // max(per_a, 1)))
    orig_sku = db.execute(text("select sku_display from products where id = :p"), {"p": orig_id}).scalar() or f"#{orig_id}"
    locked = lock_products(db, [alt_id])
    before = int(locked[alt_id].quantity_on_hand or 0) if alt_id in locked else 0
    take = min(need, max(before, 0))
    if take <= 0:
        return 0, None
    after = db.execute(
        text("update products set quantity_on_hand = greatest(0, coalesce(quantity_on_hand, 0) - :t), updated_at = now() where id = :id returning quantity_on_hand"),
        {"t": take, "id": alt_id},
    ).scalar()
    tid = None
    if after != before:
        tid = db.execute(
            text(
                "insert into inventory_transactions (product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                "values (:p, 'Adjustment', :d, :ref, :by) returning id"
            ),
            {"p": alt_id, "d": after - before, "ref": f"Alternative used for {orig_sku}, picked for order {ref}", "by": by},
        ).scalar()
        try:
            from app.ebay_sales import lower_hold_marks  # late import: ebay_sales imports this module

            lower_hold_marks(db, alt_id)
        except Exception:
            pass
    # the alternative's stock went down and the original's set-aside went down: both listings must show what is left
    try:
        from app.ebay_sales import queue_stock_push

        queue_stock_push(db, sorted({int(orig_id), int(alt_id)}))
    except Exception:
        log.exception("could not queue eBay quantity updates after an alternative was used")
    try:
        from app.amazon_listings import enqueue_product as amazon_enqueue

        for pid in sorted({int(orig_id), int(alt_id)}):
            with db.begin_nested():
                amazon_enqueue(db, pid)
    except Exception:
        log.exception("could not queue Amazon quantity updates after an alternative was used")
    return take, tid


def place_holds(db: Session, order_id: int, wanted: dict[int, int]) -> None:
    """Set parts aside for a customer who is about to pay. Raises 409 if any is no longer available.

    Call this inside the transaction that creates the order, before committing it.
    """
    locked = lock_products(db, wanted)
    ids = list(wanted)
    # Tidy up checkouts that were abandoned (their hold ran out) for these parts.
    db.execute(
        text(
            "delete from stock_reservations "
            "where status = 'hold' and expires_at <= now() and product_id = any(cast(:ids as bigint[]))"
        ),
        {"ids": ids},
    )
    unavailable = False
    from app.availability import extra_stock  # what the distributor adds (0 while that switch is off)

    extra = extra_stock(db, ids)
    for pid, qty in wanted.items():
        row = locked.get(pid)
        if row is None:
            unavailable = True
            break
        free = db.execute(text(f"select {available_sql('p')} from products p where p.id = :p"), {"p": pid}).scalar()
        if qty > int(free or 0) + extra.get(pid, 0):
            unavailable = True
            break
    if unavailable:
        db.rollback()
        raise HTTPException(
            409,
            "Some items in your cart just sold out or are being held by another checkout. "
            "Please go back to your cart to review it.",
        )
    for pid, qty in wanted.items():
        db.execute(
            text(
                "insert into stock_reservations (order_id, product_id, quantity, status, expires_at) "
                "values (:o, :p, :q, 'hold', now() + (cast(:m as integer) * interval '1 minute'))"
            ),
            {"o": order_id, "p": pid, "q": qty, "m": CHECKOUT_MINUTES + HOLD_GRACE_MINUTES},
        )


def release_holds(db: Session, order_id: int) -> None:
    """Let go of a checkout's parts (payment failed, session expired, customer started over)."""
    db.execute(text("delete from stock_reservations where order_id = :o and status = 'hold'"), {"o": order_id})


def confirm_holds(db: Session, order_id: int) -> None:
    """Payment arrived: turn the order's holds into firm reservations.

    Rebuilt from the order's own items, so it also works when the hold had already been tidied
    up, and when the order was started before reservations existed. A customer who paid always
    gets their order; if the shelf can't cover it, the order is flagged red in the warehouse.
    Running it twice gives the same result.
    """
    items = db.execute(
        text(
            "select product_id, sum(quantity) as q from order_items "
            "where order_id = :o and product_id is not null group by product_id"
        ),
        {"o": order_id},
    ).all()
    lock_products(db, [i.product_id for i in items])
    db.execute(text("delete from stock_reservations where order_id = :o"), {"o": order_id})
    for i in items:
        db.execute(
            text(
                "insert into stock_reservations (order_id, product_id, quantity, status, expires_at) "
                "values (:o, :p, :q, 'reserved', null)"
            ),
            {"o": order_id, "p": i.product_id, "q": int(i.q)},
        )
    db.execute(text("update orders set reserved_stock = true where id = :o"), {"o": order_id})


def order_shortfalls(db: Session, order_ids) -> list:
    """Paid, un-picked orders whose parts the shelf can't cover yet.

    Paid orders for a part are served oldest first: the earlier ones keep their parts and only the
    order(s) that push the total past what is on the shelf come up short. Each row has product_id,
    short (units this order is short), on_order (a purchase order is placed), expected_date and
    days_until (days from today, when an arrival date was entered). Customers see only
    "backordered" and the date; the numbers here are never sent to the browser as stock counts.
    """
    ids = [int(i) for i in order_ids]
    if not ids:
        return []
    return db.execute(
        text(
            f"""
            with r as (
              select s.order_id, s.product_id, s.quantity,
                     sum(s.quantity) over (partition by s.product_id order by o.paid_at nulls last, o.id) as running
              from stock_reservations s join orders o on o.id = s.order_id
              where s.status = 'reserved'
            )
            select r.order_id, r.product_id,
                   greatest(0, least(r.quantity, r.running - {shelf_sql('p')}))::int as short,
                   coalesce(p.on_order, false) as on_order,
                   p.expected_date,
                   case when p.expected_date is null then null else (p.expected_date - current_date) end as days_until
            from r join products p on p.id = r.product_id
            where r.order_id = any(cast(:ids as bigint[]))
              and r.running - {shelf_sql('p')} > 0
            """
        ),
        {"ids": ids},
    ).all()
