"""Regenerate golden.json with `uv run --directory api python -m tests.fixtures.workflow_crdt.generate`."""

import json
import subprocess
from base64 import b64decode, b64encode
from pathlib import Path

from loro import ExportMode, LoroDoc

from services.workflow_crdt_store import build_loro_doc_from_graph, export_graph_from_loro_doc

_PEER_MODULE = "web/app/components/workflow/collaboration/core/__tests__/workflow-crdt-peers.ts"


def main() -> None:
    """Use the installed Python and Node bindings to write both directions of the binary fixture."""
    directory = Path(__file__).parent
    graph = json.loads((directory / "graph.json").read_text())
    doc = build_loro_doc_from_graph(graph)
    python = {
        "snapshot": b64encode(doc.export(ExportMode.Snapshot())).decode(),
        "version": b64encode(doc.oplog_vv.encode()).decode(),
        "projected": export_graph_from_loro_doc(doc),
    }
    script = f"""
        import {{ readFileSync }} from 'node:fs'
        import {{ createGoldenUpdates }} from './{_PEER_MODULE}'
        const {{ snapshot, version }} = JSON.parse(readFileSync(0, 'utf8'))
        const output = createGoldenUpdates(Buffer.from(snapshot, 'base64'), Buffer.from(version, 'base64'))
        process.stdout.write(JSON.stringify(Object.fromEntries(
          Object.entries(output).map(([key, bytes]) => [key, Buffer.from(bytes).toString('base64')]),
        )))
    """
    result = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
        cwd=directory.parents[3],
        input=json.dumps(python),
        text=True,
        capture_output=True,
        check=True,
    )
    javascript = json.loads(result.stdout)
    merged = LoroDoc()
    merged.import_(b64decode(javascript["snapshot"]))
    javascript["projected"] = export_graph_from_loro_doc(merged)
    (directory / "golden.json").write_text(json.dumps({"python": python, "javascript": javascript}, indent=2) + "\n")


if __name__ == "__main__":
    main()
