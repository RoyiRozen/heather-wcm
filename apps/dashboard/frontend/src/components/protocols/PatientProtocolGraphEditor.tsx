import { useEffect, useMemo, useState } from 'react';
import {
  getPatientProtocolGraph,
  savePatientProtocolGraph,
  type PatientProtocolGraphNodeRuntime,
  type PatientProtocolGraphResponse,
  type ProtocolGraphDocument,
  type ProtocolGraphNode,
} from '../../api';
import ProtocolGraphCanvas from './ProtocolGraphCanvas';
import ProtocolGraphInspector from './ProtocolGraphInspector';

const DAY_LANE_WIDTH = 320;
const NODE_ROW_HEIGHT = 180;

interface PatientProtocolGraphEditorProps {
  protocolId: string;
  protocolName?: string;
  onClose?: () => void;
  onSaved?: () => void;
}

export default function PatientProtocolGraphEditor({
  protocolId,
  protocolName,
  onClose,
  onSaved,
}: PatientProtocolGraphEditorProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [graphResponse, setGraphResponse] = useState<PatientProtocolGraphResponse | null>(null);
  const [graph, setGraph] = useState<ProtocolGraphDocument | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  useEffect(() => {
    void loadGraph();
  }, [protocolId]);

  async function loadGraph() {
    try {
      setLoading(true);
      setError(null);

      const response = await getPatientProtocolGraph(protocolId);
      setGraphResponse(response);
      setGraph(response.graph);
      setSelectedNodeId(response.graph.nodes[0]?.id || null);
    } catch (loadError) {
      console.error('Failed to load patient protocol graph:', loadError);
      setError(loadError instanceof Error ? loadError.message : 'Failed to load patient graph');
    } finally {
      setLoading(false);
    }
  }

  const runtime = graphResponse?.runtime || {};
  const selectedNode = useMemo(
    () => graph?.nodes.find((node) => node.id === selectedNodeId) || null,
    [graph?.nodes, selectedNodeId],
  );
  const selectedRuntime = selectedNodeId ? runtime[selectedNodeId] : null;
  const incomingEdge = useMemo(
    () => graph?.edges.find((edge) => edge.targetNodeId === selectedNodeId) || null,
    [graph?.edges, selectedNodeId],
  );

  function canEditNode(runtimeEntry?: PatientProtocolGraphNodeRuntime | null): boolean {
    return !runtimeEntry || runtimeEntry.isEditable;
  }

  function updateNode(updates: Partial<ProtocolGraphNode>) {
    if (!graph || !selectedNodeId || !canEditNode(selectedRuntime)) return;

    setGraph({
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === selectedNodeId
          ? {
            ...node,
            ...updates,
            sourceType: 'instance',
          }
          : node,
      ),
    });
  }

  function updateIncomingEdge(whenOutcomes: string[] | null) {
    if (!graph || !selectedNodeId || !canEditNode(selectedRuntime)) return;

    setGraph({
      ...graph,
      edges: graph.edges.map((edge) =>
        edge.targetNodeId === selectedNodeId
          ? {
            ...edge,
            whenOutcomes: whenOutcomes && whenOutcomes.length > 0 ? whenOutcomes : null,
          }
          : edge,
      ),
    });
  }

  function addNode(channel: ProtocolGraphNode['channel']) {
    if (!graph) return;

    const dayOffset = graph.nodes.length === 0
      ? 0
      : Math.max(...graph.nodes.map((node) => node.dayOffset));
    const countInDay = graph.nodes.filter((node) => node.dayOffset === dayOffset).length;
    const nextNode: ProtocolGraphNode = {
      id: crypto.randomUUID(),
      title: channel === 'call' ? 'Manual Call' : 'Manual SMS',
      channel,
      dayOffset,
      minuteOffset: countInDay * 15,
      timeOfDay: 'morning',
      purpose: channel === 'call' ? 'follow_up_call' : 'follow_up_sms',
      checklistItems: [],
      messageTemplate: channel === 'sms' ? 'Manual patient reminder from the care team.' : null,
      promptOverride: channel === 'call' ? 'Confirm symptoms, barriers, and next steps.' : null,
      layout: { x: dayOffset * DAY_LANE_WIDTH, y: countInDay * NODE_ROW_HEIGHT },
      sourceType: 'instance',
    };

    setGraph({
      ...graph,
      nodes: [...graph.nodes, nextNode],
    });
    setSelectedNodeId(nextNode.id);
  }

  function duplicateNode() {
    if (!graph || !selectedNode || !canEditNode(selectedRuntime)) return;

    const duplicatedNode: ProtocolGraphNode = {
      ...selectedNode,
      id: crypto.randomUUID(),
      title: `${selectedNode.title} Copy`,
      layout: {
        x: selectedNode.layout.x + 40,
        y: selectedNode.layout.y + 40,
      },
      sourceType: 'instance',
    };

    setGraph({
      ...graph,
      nodes: [...graph.nodes, duplicatedNode],
    });
    setSelectedNodeId(duplicatedNode.id);
  }

  function deleteNode() {
    if (!graph || !selectedNodeId || !canEditNode(selectedRuntime)) return;

    setGraph({
      ...graph,
      nodes: graph.nodes.filter((node) => node.id !== selectedNodeId),
      edges: graph.edges.filter(
        (edge) => edge.sourceNodeId !== selectedNodeId && edge.targetNodeId !== selectedNodeId,
      ),
    });
    setSelectedNodeId(null);
  }

  async function handleSave() {
    if (!graph) return;

    try {
      setSaving(true);
      setError(null);
      const response = await savePatientProtocolGraph(protocolId, graph);
      setGraphResponse(response);
      setGraph(response.graph);
      setSelectedNodeId(response.graph.nodes.find((node) => node.id === selectedNodeId)?.id || response.graph.nodes[0]?.id || null);
      onSaved?.();
    } catch (saveError) {
      console.error('Failed to save patient graph:', saveError);
      setError(saveError instanceof Error ? saveError.message : 'Failed to save patient graph');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[520px] items-center justify-center rounded-[18px] border border-[var(--border)] bg-white" role="status" aria-label="Loading journey graph">
        <div className="h-7 w-7 animate-spin rounded-full border-[3px] border-slate-200 border-t-[var(--brand-primary)]" />
      </div>
    );
  }

  if (!graph) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
        {error || 'Failed to load patient graph.'}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-[18px] border border-[var(--border)] bg-white p-6 shadow-sm">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--fg-muted)]">
              Patient Journey Graph
            </p>
            <h3 className="mt-1.5 break-words text-lg font-semibold text-[var(--fg)]">
              {protocolName || 'Enrolled protocol'}
            </h3>
            <p className="mt-1.5 max-w-3xl text-sm leading-6 text-[var(--fg-muted)]">
              Completed and already-due nodes are locked history. Pending future nodes can be rescheduled, rewritten,
              added, or removed for this patient only.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => addNode('sms')}
              className="min-h-[40px] rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-[var(--fg)] transition-colors hover:bg-slate-50"
            >
              Add SMS
            </button>
            <button
              type="button"
              onClick={() => addNode('call')}
              className="min-h-[40px] rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-[var(--fg)] transition-colors hover:bg-slate-50"
            >
              Add Call
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-[var(--fg)] transition-colors hover:bg-slate-50"
              >
                Close
              </button>
            )}
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="min-h-[40px] rounded-xl bg-[#1f2b37] px-5 text-sm font-semibold text-white transition-all hover:-translate-y-px hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Patient Changes'}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
          {error}
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr),320px]">
        <ProtocolGraphCanvas
          key={protocolId}
          document={graph}
          runtime={runtime}
          editable
          selectedNodeId={selectedNodeId}
          onSelectNode={setSelectedNodeId}
          onChange={setGraph}
        />

        <ProtocolGraphInspector
          node={selectedNode}
          runtime={selectedRuntime}
          incomingEdge={incomingEdge}
          readOnly={!canEditNode(selectedRuntime)}
          onChangeNode={updateNode}
          onChangeIncomingEdge={updateIncomingEdge}
          onDeleteNode={deleteNode}
          onDuplicateNode={duplicateNode}
        />
      </div>
    </div>
  );
}
