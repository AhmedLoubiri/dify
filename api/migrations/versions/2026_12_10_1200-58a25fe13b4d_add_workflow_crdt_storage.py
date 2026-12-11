"""add workflow crdt storage

Revision ID: 58a25fe13b4d
Revises: b7e4c9a21f58
Create Date: 2026-12-10 12:00:00.000000

"""

import sqlalchemy as sa
from alembic import op

from models.types import BinaryData, StringUUID

revision = "58a25fe13b4d"
down_revision = "b7e4c9a21f58"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Create app checkpoints and the append-only update log."""
    op.create_table(
        "workflow_crdt_states",
        sa.Column("app_id", StringUUID(), nullable=False),
        sa.Column("tenant_id", StringUUID(), nullable=False),
        sa.Column("snapshot", BinaryData(), nullable=False),
        sa.Column("version_vector", BinaryData(), nullable=False),
        sa.Column("base_draft_hash", sa.String(64), nullable=False),
        sa.Column("pending_updates", BinaryData(), nullable=True),
        sa.Column("schema_version", sa.Integer(), nullable=False, server_default=sa.text("1")),
        sa.Column("epoch", sa.BigInteger(), nullable=False, server_default=sa.text("1")),
        sa.Column("applied_seq", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column("updated_by", StringUUID(), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False, server_default=sa.func.current_timestamp()),
        sa.PrimaryKeyConstraint("app_id", name="workflow_crdt_states_pkey"),
    )
    op.create_index("workflow_crdt_states_tenant_idx", "workflow_crdt_states", ["tenant_id"])
    op.create_table(
        "workflow_crdt_updates",
        sa.Column("seq", sa.BigInteger().with_variant(sa.Integer(), "sqlite"), nullable=False, autoincrement=True),
        sa.Column("app_id", StringUUID(), nullable=False),
        sa.Column("tenant_id", StringUUID(), nullable=False),
        sa.Column("epoch", sa.BigInteger(), nullable=False),
        sa.Column("update_bytes", BinaryData(), nullable=False),
        sa.Column("user_id", StringUUID(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.current_timestamp()),
        sa.PrimaryKeyConstraint("seq", name="workflow_crdt_updates_pkey"),
        sqlite_autoincrement=True,
    )
    op.create_index("workflow_crdt_updates_app_epoch_seq_idx", "workflow_crdt_updates", ["app_id", "epoch", "seq"])


def downgrade() -> None:
    """Remove the Loro tables and retain the legacy workflow drafts."""
    op.drop_table("workflow_crdt_updates")
    op.drop_table("workflow_crdt_states")
