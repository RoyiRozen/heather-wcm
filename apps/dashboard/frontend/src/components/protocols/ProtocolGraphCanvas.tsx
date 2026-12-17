import { useEffect, useRef, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type {
  PatientProtocolGraphNodeRuntime,
  ProtocolGraphDocument,
  ProtocolGraphEdge,
  ProtocolGraphNode,
} from '../../api';

interface ProtocolGraphCanvasProps {
  document: ProtocolGraphDocument;
  runtime?: Record<string, PatientProtocolGraphNodeRuntime>;
  editable?: boolean;
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string | null) => void;
  onChange?: (graph: ProtocolGraphDocument) => void;
  /** Read-only preview inside a card: a shorter canvas without the minimap. */
  compact?: boolean;
}

type FlowNode = Node<{
  node: ProtocolGraphNode;
  runtime?: PatientProtocolGraphNodeRuntime;
  editable: boolean;
}>;

type FlowEdge = Edge<{
  whenOutcomes: string[] | null;
}>;

const NODE_TYPES = { protocolNode: ProtocolNodeCard };

export default function ProtocolGraphCanvas({
  document,
  runtime,
  editable = false,
  selectedNodeId = null,
  onSelectNode,
  onChange,
  compact = false,
}: ProtocolGraphCanvasProps) {
  const [nodes, setNodes] = useState<FlowNode[]>(() => toFlowNodes(document.nodes, runtime, editable, selectedNodeId));
  const [edges, setEdges] = useState<FlowEdge[]>(() => toFlowEdges(document.edges));
  const [viewport, setViewport] = useState(document.viewport);
  const pendingEmitRef = useRef(false);

  useEffect(() => {
    pendingEmitRef.current = false;
    setNodes(toFlowNodes(document.nodes, runtime, editable, selectedNodeId));
    setEdges(toFlowEdges(document.edges));
    setViewport(document.viewport);
  }, [document, runtime, editable, selectedNodeId]);

  useEffect(() => {
    if (!onChange || !pendingEmitRef.current) {
      return;
    }

    pendingEmitRef.current = false;
    onChange(buildGraphDocument(nodes, edges, viewport));
  }, [edges, nodes, onChange, viewport]);

  function handleNodesChange(changes: NodeChange<FlowNode>[]) {
    // Measurement / selection changes don't alter the saved document. Emitting
    // them made the parent hand back a fresh `document`, which reset the nodes
    // to unmeasured (visibility: hidden) and re-triggered measurement forever.
    if (changes.some((change) => change.type !== 'dimensions' && change.type !== 'select')) {
      pendingEmitRef.current = true;
    }
    setNodes((currentNodes) => {
      return applyNodeChanges(changes, currentNodes);
    });
  }

  function handleEdgesChange(changes: EdgeChange<FlowEdge>[]) {
    pendingEmitRef.current = true;
    setEdges((currentEdges) => {
      return applyEdgeChanges(changes, currentEdges);
    });
  }

  function handleConnect(connection: Connection) {
    if (!editable || !connection.source || !connection.target) return;

    pendingEmitRef.current = true;
    setEdges((currentEdges) => {
      const filteredEdges = currentEdges.filter((edge) => edge.target !== connection.target);
      return addEdge(
        {
          ...connection,
          id: crypto.randomUUID(),
          type: 'smoothstep',
          label: 'Any outcome',
          data: { whenOutcomes: null },
          style: { strokeWidth: 2, stroke: '#7c9cbf' },
        },
        filteredEdges,
      ) as FlowEdge[];
    });
  }

  const dayOffsets = Array.from(new Set(document.nodes.map((node) => node.dayOffset))).sort((left, right) => left - right);

  return (
    <div className={`relative h-full ${compact ? 'min-h-[340px]' : 'min-h-[540px]'} overflow-hidden rounded-[18px] border border-[var(--border)] bg-[radial-gradient(circle_at_top_left,rgba(167,207,242,0.18),transparent_38%),linear-gradient(180deg,#ffffff,#f7fafc)]`}>
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          nodesDraggable={editable}
          nodesConnectable={editable}
          elementsSelectable
          zoomOnScroll
          panOnDrag
          fitView={false}
          defaultViewport={document.viewport}
          onNodesChange={handleNodesChange}
          onEdgesChange={handleEdgesChange}
          onConnect={handleConnect}
          onNodeClick={(_, node) => onSelectNode?.(node.id)}
          onPaneClick={() => onSelectNode?.(null)}
          onMoveEnd={(_, nextViewport) => {
            const resolvedViewport = {
              x: nextViewport.x,
              y: nextViewport.y,
              zoom: nextViewport.zoom,
            };
            pendingEmitRef.current = true;
            setViewport(resolvedViewport);
          }}
          minZoom={0.3}
          maxZoom={1.8}
          defaultEdgeOptions={{
            type: 'smoothstep',
            style: { strokeWidth: 2, stroke: '#7c9cbf' },
          }}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} color="rgba(120, 141, 167, 0.18)" />
          {!compact && (
            <MiniMap
              pannable
              zoomable
              nodeColor={(node) => {
                const flowNode = node as FlowNode;
                return flowNode.data.runtime?.status === 'completed' ? '#8fbfa8' : '#c9d3de';
              }}
              className="rounded-xl border border-white/80 bg-white/90"
            />
          )}
          <Controls className="rounded-xl border border-white/80 bg-white/90 shadow-sm" />
          {/* The card preview keeps the authored viewport, where nodes start at the
              top-left — park the day legend bottom-right (the minimap's slot) so
              it never sits on top of them. */}
          <Panel position={compact ? 'bottom-right' : 'top-left'}>
            <div className="max-w-[420px] rounded-xl border border-white/70 bg-white/90 px-4 py-3 shadow-sm backdrop-blur">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--fg-muted)]">
                Journey days
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {dayOffsets.length === 0 ? (
                  <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">
                    No days configured
                  </span>
                ) : (
                  dayOffsets.map((dayOffset) => (
                    <span
                      key={dayOffset}
                      className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium tabular-nums text-slate-700"
                    >
                      Day {dayOffset}
                    </span>
                  ))
                )}
              </div>
            </div>
          </Panel>
        </ReactFlow>
      </ReactFlowProvider>
    </div>
  );
}

function buildGraphDocument(
  nodes: FlowNode[],
  edges: FlowEdge[],
  viewport: ProtocolGraphDocument['viewport'],
): ProtocolGraphDocument {
  return {
    nodes: nodes.map((node) => ({
      ...node.data.node,
      layout: {
        x: Math.round(node.position.x),
        y: Math.round(node.position.y),
      },
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      sourceNodeId: edge.source,
      targetNodeId: edge.target,
      whenOutcomes: edge.data?.whenOutcomes ?? null,
    })),
    viewport,
  };
}

function ProtocolNodeCard({
  data,
  selected,
}: {
  data: FlowNode['data'];
  selected?: boolean;
}) {
  const runtime = data.runtime;
  const nodeEditable = runtime ? runtime.isEditable : data.editable;
  const isLocked = !nodeEditable;
  // completed = Sage, scheduled/pending = Sky, skipped/missed = Coral,
  // blocked = Sand, cancelled = neutral.
  const badgeTone = runtime?.status === 'completed'
    ? 'bg-emerald-100 text-emerald-700'
    : runtime?.status === 'skipped' || runtime?.status === 'missed' || runtime?.status === 'failed'
      ? 'bg-red-100 text-red-700'
      : runtime?.status === 'cancelled'
        ? 'bg-slate-100 text-slate-600'
        : runtime?.isBlocked
          ? 'bg-amber-100 text-amber-700'
          : 'bg-sky-100 text-sky-700';

  return (
    <div
      className={`min-w-[260px] max-w-[280px] rounded-[14px] border p-4 shadow-[0_6px_18px_rgba(31,43,55,0.08)] transition-all ${
        selected
          ? 'border-[var(--brand-primary)] bg-white ring-2 ring-[var(--brand-primary)]/20'
          : 'border-slate-200 bg-white'
      }`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={nodeEditable ? '' : 'opacity-0'}
        style={{ width: 10, height: 10, background: '#4E7BA6', border: '2px solid white' }}
      />
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-sm font-semibold leading-snug text-[var(--fg)]">{data.node.title}</p>
          <p className="mt-1 text-xs font-medium tabular-nums text-[var(--fg-muted)]">
            {data.node.channel === 'call' ? 'Phone Call' : 'SMS'} • Day {data.node.dayOffset}
          </p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${badgeTone}`}>
          {runtime?.status || (isLocked ? 'Locked' : 'Editable')}
        </span>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium capitalize text-slate-600">
          {data.node.purpose.replace(/_/g, ' ')}
        </span>
        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium capitalize text-slate-600">
          +{data.node.minuteOffset} min
        </span>
        {data.node.checklistItems.slice(0, 2).map((item) => (
          <span
            key={item.key}
            className="rounded-full bg-sky-100 px-2.5 py-1 text-xs font-medium text-sky-700"
          >
            {item.label}
          </span>
        ))}
      </div>

      {runtime && (
        <div className="mt-3 rounded-[10px] bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">
          <p>Scheduled {new Date(runtime.scheduledAt).toLocaleString()}</p>
          {runtime.outcome && <p className="mt-1">Outcome: {runtime.outcome.replace(/_/g, ' ')}</p>}
          {runtime.blockedReason && <p className="mt-1">Blocked: {runtime.blockedReason.replace(/_/g, ' ')}</p>}
        </div>
      )}

      <Handle
        type="source"
        position={Position.Right}
        className={nodeEditable ? '' : 'opacity-0'}
        style={{ width: 10, height: 10, background: '#4E7BA6', border: '2px solid white' }}
      />
    </div>
  );
}

function toFlowNodes(
  nodes: ProtocolGraphNode[],
  runtime: Record<string, PatientProtocolGraphNodeRuntime> | undefined,
  editable: boolean,
  selectedNodeId: string | null,
): FlowNode[] {
  return nodes.map((node) => ({
    id: node.id,
    type: 'protocolNode',
    position: node.layout,
    selected: node.id === selectedNodeId,
    draggable: runtime?.[node.id] ? runtime[node.id].isEditable : editable,
    connectable: runtime?.[node.id] ? runtime[node.id].isEditable : editable,
    data: {
      node,
      runtime: runtime?.[node.id],
      editable,
    },
  }));
}

function toFlowEdges(edges: ProtocolGraphEdge[]): FlowEdge[] {
  return edges.map((edge) => ({
    id: edge.id,
    source: edge.sourceNodeId,
    target: edge.targetNodeId,
    type: 'smoothstep',
    label: edge.whenOutcomes?.length ? edge.whenOutcomes.join(', ') : 'Any outcome',
    labelStyle: {
      fontSize: 12,
      fontWeight: 600,
      fill: '#4b5563',
    },
    style: {
      strokeWidth: edge.whenOutcomes?.length ? 2.5 : 2,
      stroke: edge.whenOutcomes?.length ? '#B57A43' : '#7c9cbf',
    },
    data: {
      whenOutcomes: edge.whenOutcomes,
    },
  }));
}
