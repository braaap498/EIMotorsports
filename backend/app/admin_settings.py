"""
Store-wide admin settings (the admin Settings page).

  GET /admin/settings   admin/owner   every setting with its current value
  PUT /admin/settings   admin/owner   change one or more settings

Stored as one JSON row in the existing site_pages table (slug "admin-settings"), so no migration is
needed. To add a setting later, add a field with its default to Settings and one to SettingsIn.
"""
import json
from typing import Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import require_admin
from app.database import get_db

SLUG = "admin-settings"

admin_router = APIRouter(prefix="/settings", tags=["admin-settings"], dependencies=[Depends(require_admin)])


class Settings(BaseModel):
    show_sku_assign: bool = False  # the "Catalog-ordered SKUs" box on the Products page


class SettingsIn(BaseModel):
    show_sku_assign: Optional[bool] = None


def load_settings(db: Session) -> Settings:
    raw = db.execute(text("select body from site_pages where slug = :s"), {"s": SLUG}).scalar()
    try:
        return Settings(**json.loads(raw)) if raw else Settings()
    except (ValueError, TypeError):
        return Settings()


@admin_router.get("")
def get_settings(db: Session = Depends(get_db)) -> Settings:
    return load_settings(db)


@admin_router.put("")
def save_settings(body: SettingsIn, db: Session = Depends(get_db)) -> Settings:
    new = load_settings(db).model_copy(update=body.model_dump(exclude_none=True))
    db.execute(
        text(
            "insert into site_pages (slug, title, body, updated_at) values (:s, 'Admin settings', :b, now()) "
            "on conflict (slug) do update set body = excluded.body, updated_at = now()"
        ),
        {"s": SLUG, "b": new.model_dump_json()},
    )
    db.commit()
    return new
