# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["pyarrow==23.0.1"]
# ///

from argparse import ArgumentParser
from datetime import datetime
from decimal import Decimal
from hashlib import blake2s
from json import loads
from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow as pa
import pyarrow.parquet as pq


OUTPUT = Path(__file__).resolve().parents[3] / ".local" / "phase-0" / "parquet"
SCHEMA = pa.schema(
    [
        ("row_id", pa.int32()),
        ("label", pa.string()),
        ("big_value", pa.int64()),
        ("amount", pa.decimal128(30, 10)),
        ("recorded_at", pa.timestamp("us")),
    ],
    metadata={b"duck_parade_fixture": b"phase-0-v1"},
)
ROWS = [
    (4, "four", 42, Decimal("1.0000000001"), None),
    (
        2, "", -(2**53 + 1), Decimal("-12345678901234567890.9876543210"),
        datetime(1969, 12, 31, 23, 59, 59, 999999),
    ),
    (6, "six", 6, None, None),
    (
        1, None, 2**53 + 1, Decimal("12345678901234567890.1234567890"),
        datetime(2024, 2, 29, 12, 34, 56, 123456),
    ),
    (5, "five", 5, Decimal("-1.1000000000"), None),
    (7, "seven", 7, None, None),
    (3, "合成", None, Decimal("0.0000000000"), None),
]


def main():
    parser = ArgumentParser(description="Generate the Phase 0 synthetic Parquet fixtures.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--load", action="store_true", help="Generate the larger performance fixture.")
    mode.add_argument("--cancel-probe", action="store_true", help="Generate a fixture with a large footer.")
    mode.add_argument("--inspection", action="store_true", help="Generate nested schemas with different ID constraints.")
    options = parser.parse_args()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=OUTPUT) as staged:
        if options.load:
            files = generate_load_fixture(Path(staged))
        elif options.cancel_probe:
            files = generate_cancel_fixture(Path(staged))
        elif options.inspection:
            files = generate_inspection_fixtures(Path(staged))
        else:
            files = generate_small_fixtures(Path(staged))
        for file in files:
            file.replace(OUTPUT / file.name)
            print(f"Generated {file.name}")


def generate_small_fixtures(staged):
    empty_file = staged / "empty.parquet"
    populated_file = staged / "multiple-row-groups.parquet"

    with pq.ParquetWriter(empty_file, SCHEMA, compression="zstd"):
        pass  # Write a valid schema and footer with zero row groups.
    table = pa.Table.from_pylist(
        [dict(zip(SCHEMA.names, row, strict=True)) for row in ROWS], schema=SCHEMA
    )
    pq.write_table(table, populated_file, row_group_size=3, compression="zstd")
    return [empty_file, populated_file]


def generate_inspection_fixtures(staged):
    files = []
    for nullable in (False, True):
        schema = pa.schema([
            pa.field("items", pa.list_(pa.struct([("id", pa.int32())])), nullable=False),
            pa.field("id", pa.int64(), nullable=nullable),
            pa.field("amount", pa.decimal128(38, 2)),
        ])
        rows = [
            {"items": [{"id": None}], "id": 2**53, "amount": Decimal("999999999999999999999999999999999999.98")},
            {"items": [], "id": 2**53 + 1, "amount": Decimal("999999999999999999999999999999999999.99")},
        ]
        file = staged / ("optional.parquet" if nullable else "required.parquet")
        pq.write_table(pa.Table.from_pylist(rows, schema=schema), file)
        files.append(file)
    return files


def generate_load_fixture(staged):
    spec = loads(Path(__file__).with_name("load.json").read_text(encoding="utf-8"))
    file = staged / spec["filename"]
    group_size = spec["rowGroupSize"]
    templates = sorted(ROWS)
    with pq.ParquetWriter(file, SCHEMA, compression="zstd") as writer:
        for start in range(1, spec["rowCount"] + 1, group_size):
            rows = []
            for row_id in range(start, min(start + group_size, spec["rowCount"] + 1)):
                _, label, big_value, amount, recorded_at = templates[(row_id - 1) % len(templates)]
                if label is not None:
                    digest = blake2s(str(row_id).encode("ascii"), digest_size=24).hexdigest()
                    label = f"{label}:{digest}"
                rows.append(dict(zip(SCHEMA.names, (row_id, label, big_value, amount, recorded_at), strict=True)))
            writer.write_table(pa.Table.from_pylist(rows, schema=SCHEMA), row_group_size=group_size)
    return [file]


def generate_cancel_fixture(staged):
    file = staged / "cancel-probe.parquet"
    row = pa.Table.from_pylist([dict(zip(SCHEMA.names, ROWS[0], strict=True))], schema=SCHEMA)
    with pq.ParquetWriter(file, SCHEMA, compression="zstd") as writer:
        for _ in range(30000):
            writer.write_table(row)
    return [file]


if __name__ == "__main__":
    main()
