import { useEffect, useMemo, useState } from 'react';
import {
  createProtocolGraphTemplate,
  getProtocolTemplateGraph,
  getProtocolTemplates,
  updateProtocolGraphTemplate,
  type ProtocolGraphDocument,
  type ProtocolGraphNode,
  type ProtocolTemplate,
} from '../../api';
import ProtocolGraphCanvas from '../protocols/ProtocolGraphCanvas';
import ProtocolGraphInspector from '../protocols/ProtocolGraphInspector';

const DAY_LANE_WIDTH = 320;
const NODE_ROW_HEIGHT = 180;

const SAMPLE_GRAPH: ProtocolGraphDocument = {
  nodes: [
    {
      id: crypto.randomUUID(),
      title: 'Introduction SMS',
      channel: 'sms',
      dayOffset: 0,
      minuteOffset: 0,
      timeOfDay: 'morning',
      purpose: 'introduction',
      checklistItems: [
        { key: 'introduce_program', label: 'Introduce the program', required: true },
      ],
      messageTemplate: 'Welcome to the care program. We will check in with you over the next few days.',
      promptOverride: null,
      layout: { x: 0, y: 0 },
      sourceType: 'template',
    },
    {
      id: crypto.randomUUID(),
      title: 'Introduction Call',
      channel: 'call',
      dayOffset: 0,
      minuteOffset: 20,
      timeOfDay: 'morning',
      purpose: 'introduction_call',
      checklistItems: [
        { key: 'confirm_enrollment', label: 'Confirm enrollment', required: true },
        { key: 'collect_needs', label: 'Capture immediate needs', required: true },
      ],
      messageTemplate: null,
      promptOverride: 'Introduce the care team and confirm how the patient prefers to be contacted.',
      layout: { x: 0, y: NODE_ROW_HEIGHT },
      sourceType: 'template',
    },
    {
      id: crypto.randomUUID(),
      title: 'Day 1 Symptoms Check',
      channel: 'call',
      dayOffset: 1,
      minuteOffset: 0,
      timeOfDay: 'morning',
      purpose: 'symptom_check',
      checklistItems: [
        { key: 'symptoms_reviewed', label: 'Review symptoms', required: true },
        { key: 'education_shared', label: 'Share education', required: true },
      ],
      messageTemplate: null,
      promptOverride: 'Ask about current symptoms, reinforce the care plan, and confirm any barriers.',
      layout: { x: DAY_LANE_WIDTH, y: 0 },
      sourceType: 'template',
    },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 0.8 },
};

export default function ProtocolBuilderTab() {
  const [templates, setTemplates] = useState<ProtocolTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [title, setTitle] = useState('Northwell Protocol');
  const [description, setDescription] = useState('Graph-based care protocol for day-based outreach.');
  const [graph, setGraph] = useState<ProtocolGraphDocument>(SAMPLE_GRAPH);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  useEffect(() => {
    void loadTemplates();
  }, []);

  async function loadTemplates() {
    try {
      setLoading(true);
      setError(null);

      const result = await getProtocolTemplates();
      const orderedTemplates = [...result.custom, ...result.presets];
      setTemplates(orderedTemplates);

      if (orderedTemplates[0]?.id) {
        await selectTemplate(orderedTemplates[0].id);
      }
    } catch (loadError) {
      console.error('Failed to load protocol templates:', loadError);
      setError(loadError instanceof Error ? loadError.message : 'Failed to load protocol templates');
    } finally {
      setLoading(false);
    }
  }

  async function selectTemplate(templateId: string) {
    try {
      setSelectedTemplateId(templateId);
      const result = await getProtocolTemplateGraph(templateId);
      setTitle(result.template.name);
      setDescription(result.template.description || '');
      setGraph(result.graph);
      setSelectedNodeId(result.graph.nodes[0]?.id || null);
    } catch (loadError) {
      console.error('Failed to load template graph:', loadError);
      setError(loadError instanceof Error ? loadError.message : 'Failed to load template graph');
    }
  }

  const selectedTemplate = useMemo(
    () => templates.find((template) => template.id === selectedTemplateId) || null,
    [templates, selectedTemplateId],
  );

  const selectedNode = useMemo(
    () => graph.nodes.find((node) => node.id === selectedNodeId) || null,
    [graph.nodes, selectedNodeId],
  );

  const incomingEdge = useMemo(
    () => graph.edges.find((edge) => edge.targetNodeId === selectedNodeId) || null,
    [graph.edges, selectedNodeId],
  );

  function createFreshTemplate() {
    const freshGraph: ProtocolGraphDocument = {
      ...SAMPLE_GRAPH,
      nodes: SAMPLE_GRAPH.nodes.map((node, index) => ({
        ...node,
        id: crypto.randomUUID(),
        layout: { x: node.layout.x, y: index * NODE_ROW_HEIGHT },
      })),
      edges: SAMPLE_GRAPH.edges.map((edge) => ({
        ...edge,
        id: crypto.randomUUID(),
      })),
    };

    setSelectedTemplateId(null);
    setTitle('New Shared Protocol');
    setDescription('Editable shared protocol for the care team.');
    setGraph(freshGraph);
    setSelectedNodeId(freshGraph.nodes[0]?.id || null);
  }

  function updateNode(updates: Partial<ProtocolGraphNode>) {
    if (!selectedNodeId) return;

    setGraph((current) => ({
      ...current,
      nodes: current.nodes.map((node) =>
        node.id === selectedNodeId
          ? {
            ...node,
            ...updates,
          }
          : node,
      ),
    }));
  }

  function updateIncomingEdge(whenOutcomes: string[] | null) {
    if (!selectedNodeId) return;

    setGraph((current) => ({
      ...current,
      edges: current.edges.map((edge) =>
        edge.targetNodeId === selectedNodeId
          ? {
            ...edge,
            whenOutcomes: whenOutcomes && whenOutcomes.length > 0 ? whenOutcomes : null,
          }
          : edge,
      ),
    }));
  }

  function addNode(channel: ProtocolGraphNode['channel']) {
    setGraph((current) => {
      const dayOffset = current.nodes.length === 0
        ? 0
        : Math.max(...current.nodes.map((node) => node.dayOffset));
      const countInDay = current.nodes.filter((node) => node.dayOffset === dayOffset).length;
      const nextNode: ProtocolGraphNode = {
        id: crypto.randomUUID(),
        title: channel === 'call' ? 'Phone Call' : 'SMS Reminder',
        channel,
        dayOffset,
        minuteOffset: countInDay * 15,
        timeOfDay: 'morning',
        purpose: channel === 'call' ? 'wellness_check' : 'sms_reminder',
        checklistItems: [],
        messageTemplate: channel === 'sms' ? 'Quick reminder from your care team.' : null,
        promptOverride: channel === 'call' ? 'Check in on symptoms and barriers.' : null,
        layout: {
          x: dayOffset * DAY_LANE_WIDTH,
          y: countInDay * NODE_ROW_HEIGHT,
        },
        sourceType: 'template',
      };

      setSelectedNodeId(nextNode.id);

      return {
        ...current,
        nodes: [...current.nodes, nextNode],
      };
    });
  }

  function duplicateNode() {
    if (!selectedNode) return;

    setGraph((current) => {
      const duplicatedNode: ProtocolGraphNode = {
        ...selectedNode,
        id: crypto.randomUUID(),
        title: `${selectedNode.title} Copy`,
        layout: {
          x: selectedNode.layout.x + 40,
          y: selectedNode.layout.y + 40,
        },
      };

      setSelectedNodeId(duplicatedNode.id);

      return {
        ...current,
        nodes: [...current.nodes, duplicatedNode],
      };
    });
  }

  function deleteNode() {
    if (!selectedNodeId) return;

    setGraph((current) => ({
      ...current,
      nodes: current.nodes.filter((node) => node.id !== selectedNodeId),
      edges: current.edges.filter(
        (edge) => edge.sourceNodeId !== selectedNodeId && edge.targetNodeId !== selectedNodeId,
      ),
    }));
    setSelectedNodeId(null);
  }

  async function handleSave() {
    try {
      setSaving(true);
      setError(null);

      if (!title.trim()) {
        setError('Template name is required.');
        return;
      }

      const result = selectedTemplate && selectedTemplate.type === 'custom'
        ? await updateProtocolGraphTemplate(selectedTemplate.id, {
          name: title.trim(),
          description: description.trim(),
          accessScope: 'shared',
          graph,
        })
        : await createProtocolGraphTemplate({
          name: title.trim(),
          description: description.trim(),
          accessScope: 'shared',
          graph,
        });

      await loadTemplates();
      setSelectedTemplateId(result.template.id);
      setTitle(result.template.name);
      setDescription(result.template.description || '');
      setGraph(result.graph);
      setSelectedNodeId(result.graph.nodes[0]?.id || null);
    } catch (saveError) {
      console.error('Failed to save graph template:', saveError);
      setError(saveError instanceof Error ? saveError.message : 'Failed to save protocol graph');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-[18px] border border-[#e5e7eb] bg-white p-6 shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)]">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.13em] text-[#4b5563]">
              Protocol Builder
            </p>
            <h2 className="mt-2 text-[22px] font-semibold leading-tight text-[#1f2b37]">Versioned node workflows</h2>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-[#4b5563]">
              Build shared care protocols on a pan-and-zoom canvas. Saving a published template creates a new version,
              so current patient enrollments stay frozen on the graph they started with.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={createFreshTemplate}
              className="rounded-xl border border-[#d3d7de] bg-white px-4 py-2.5 text-sm font-semibold text-[#1f2b37] transition-colors hover:border-[#4E7BA6] hover:bg-[#E6F1FB]"
            >
              New Template
            </button>
            <button
              type="button"
              onClick={() => addNode('sms')}
              className="rounded-xl border border-[#d3d7de] bg-white px-4 py-2.5 text-sm font-semibold text-[#1f2b37] transition-colors hover:border-[#4E7BA6] hover:bg-[#E6F1FB]"
            >
              Add SMS
            </button>
            <button
              type="button"
              onClick={() => addNode('call')}
              className="rounded-xl border border-[#d3d7de] bg-white px-4 py-2.5 text-sm font-semibold text-[#1f2b37] transition-colors hover:border-[#4E7BA6] hover:bg-[#E6F1FB]"
            >
              Add Call
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="rounded-xl border border-[#1f2b37] bg-[#1f2b37] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? 'Saving…' : selectedTemplate ? 'Save New Version' : 'Save Shared Template'}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-[#f5b3a2] bg-[#FBE7E0] px-4 py-3 text-sm leading-relaxed text-[#8c3829]">
          {error}
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[300px,minmax(0,1fr),320px]">
        <div className="rounded-[18px] border border-[#e5e7eb] bg-white p-5 shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)]">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.13em] text-[#4b5563]">
                Templates
              </p>
              <p className="mt-1 text-sm text-[#4b5563]">
                Shared protocols and preset references.
              </p>
            </div>
            {loading && <div className="h-5 w-5 animate-spin rounded-full border-b-2 border-[#4E7BA6]" role="status" aria-label="Loading templates" />}
          </div>

          <div className="mt-4 space-y-2">
            {templates.map((template) => (
              <button
                key={template.id}
                type="button"
                onClick={() => void selectTemplate(template.id)}
                className={`w-full rounded-xl border px-4 py-3 text-left transition-colors ${
                  template.id === selectedTemplateId
                    ? 'border-[#4E7BA6] bg-[#E6F1FB]'
                    : 'border-[#e5e7eb] bg-white hover:border-[#4E7BA6] hover:bg-[rgba(230,241,251,0.55)]'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 break-words text-sm font-semibold text-[#1f2b37]">{template.name}</p>
                  <span className="rounded-full bg-[#f3f4f6] px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-[#4b5563]">
                    {template.type === 'preset' ? 'Preset' : template.accessScope}
                  </span>
                </div>
                <p className="mt-2 text-[13px] text-[#4b5563]">
                  Version {template.version} • {template.touchpointCount || template.touchpoints?.length || 0} nodes
                </p>
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-4">
          <div className="rounded-[18px] border border-[#e5e7eb] bg-white p-5 shadow-[0_1px_2px_rgba(17,24,39,0.04),0_2px_8px_-2px_rgba(17,24,39,0.06)]">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr),minmax(0,1.2fr)]">
              <div>
                <label className="text-xs font-semibold uppercase tracking-[0.13em] text-[#4b5563]">
                  Template name
                </label>
                <input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className="mt-2 w-full rounded-xl border border-[#d3d7de] bg-white px-4 py-2.5 text-sm text-[#111111] focus:border-[#4E7BA6] focus:outline-none focus:ring-2 focus:ring-[#4E7BA6]/20"
                />
              </div>
              <div>
                <label className="text-xs font-semibold uppercase tracking-[0.13em] text-[#4b5563]">
                  Description
                </label>
                <input
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  className="mt-2 w-full rounded-xl border border-[#d3d7de] bg-white px-4 py-2.5 text-sm text-[#111111] focus:border-[#4E7BA6] focus:outline-none focus:ring-2 focus:ring-[#4E7BA6]/20"
                />
              </div>
            </div>
          </div>

          <ProtocolGraphCanvas
            key={selectedTemplateId || 'new-template'}
            document={graph}
            editable
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
            onChange={setGraph}
          />
        </div>

        <ProtocolGraphInspector
          node={selectedNode}
          incomingEdge={incomingEdge}
          onChangeNode={updateNode}
          onChangeIncomingEdge={updateIncomingEdge}
          onDeleteNode={deleteNode}
          onDuplicateNode={duplicateNode}
        />
      </div>
    </div>
  );
}
