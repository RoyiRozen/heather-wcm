/**
 * R2 P2-27: which log_teach_back_result schema a call registered. The v3
 * (one pass) schema fixes `attempts` to [1]; the v1 schema the call keeps when
 * FEATURE_ED_TEACHBACK_V2 runs it (or on a wound call) allows 1 to 3. The
 * router reads this so its teach-back results match the schema the model has.
 * Pure: the session reads it off the tool lists it already built.
 */
type ToolLike = { name?: string; parameters?: unknown };

function isOnePassSchema(tool: ToolLike): boolean {
  const parameters = tool.parameters as { properties?: { attempts?: { enum?: unknown } } } | undefined;
  const attempts = parameters?.properties?.attempts?.enum;
  return Array.isArray(attempts) && attempts.length === 1 && attempts[0] === 1;
}

/**
 * true = the call carries the v3 schema; false = it carries another
 * log_teach_back_result schema; undefined = the call has no such tool (every HF
 * call), so the router keeps today's switch-only rule.
 */
export function teachBackV3SchemaOnCall(toolLists: ReadonlyArray<ReadonlyArray<ToolLike> | undefined>): boolean | undefined {
  let found: boolean | undefined;
  for (const list of toolLists) {
    for (const tool of list ?? []) {
      if (tool?.name !== 'log_teach_back_result') continue;
      if (isOnePassSchema(tool)) return true;
      found = false;
    }
  }
  return found;
}
