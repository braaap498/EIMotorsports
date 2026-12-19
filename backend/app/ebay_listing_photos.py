"""
The photo of the eBay LISTING that sold, for the order screens (Pick & ship list, the pick screen, the eBay Sales lines).

Several eBay listings can be linked to one product (merged duplicates), and each can show a different picture (a different color, a
different pack size). The product's main photo is the same for all of them, so an order for the red one would show the blue one.

Same order the eBay Listings page uses for a row:
  1. the listing's own saved photo set (ebay_listings.photos, filled by the photo import's "listing originals" run and by merges)
  2. photos saved under its own item number (product_photos.storage_path starting 'EBAY-<item number>')
Callers fall back to the product's main photo when this finds nothing. Nothing here changes data, and a failure returns {} so the
order screens keep working with the product photos.
"""
import logging
import re
from typing import Iterable, Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.images import thumb_url

log = logging.getLogger(__name__)


def digits(item_id) -> str:
    """An eBay item number as digits only (order lines and listings are not always stored the same way)."""
    return re.sub(r"[^0-9]", "", str(item_id or ""))


def listing_thumbs(db: Session, item_ids: Iterable) -> dict:
    """{item number (digits): thumbnail url} for the listings that have a photo of their own. Missing ones are left out."""
    ids = sorted({d for d in (digits(i) for i in item_ids) if d})
    if not ids:
        return {}
    try:
        rows = db.execute(
            text(
                """
                select x.item_id,
                       coalesce(
                         (select e->>'image_key'
                            from ebay_listings el,
                                 jsonb_array_elements(case when jsonb_typeof(el.photos) = 'array' then el.photos else '[]'::jsonb end)
                                   with ordinality as t(e, n)
                           where el.ebay_item_id = x.item_id and coalesce(e->>'image_key', '') <> ''
                           order by (coalesce(e->>'is_primary', '') = 'true') desc,
                                    case when (e->>'sort_order') ~ '^[0-9]+$' then (e->>'sort_order')::int else 0 end, n
                           limit 1),
                         (select ph.image_key from product_photos ph
                           where split_part(ph.storage_path, '/', 1) = 'EBAY-' || x.item_id and coalesce(ph.image_key, '') <> ''
                           order by ph.is_primary desc, ph.sort_order, ph.id limit 1)
                       ) as image_key
                from unnest(cast(:ids as text[])) as x(item_id)
                """
            ),
            {"ids": ids},
        ).all()
    except Exception:
        db.rollback()
        log.exception("could not look up the photos of the eBay listings")
        return {}
    return {r.item_id: thumb_url(r.image_key) for r in rows if r.image_key}


def pick_thumb(listing: dict, item_id, product_thumb: Optional[str]) -> Optional[str]:
    """The listing's photo when it has one, otherwise the product's."""
    return listing.get(digits(item_id)) or product_thumb
