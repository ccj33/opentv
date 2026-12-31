import { isDeepStrictEqual } from 'node:util';
import { findDownstreamNodeIds, getStaleNodeIds } from '../../shared/canvas-graph.ts';
import { withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { isTemplateMedia } from '../../shared/media-refs.ts';
import type { AssetRef, CanvasDocument, CanvasNode, ModelDescriptor, NodeTake, ProjectMetadata } from '../../shared/types.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { videoRecoveryInput } from './video-batch.ts';
import { changedSettings } from './node-status.ts';
import { captureRunInputs, fingerprint, takeFingerprints } from './run-review.ts';

export async function matchesRevertedTake(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, take: NodeTake, assets: AssetRef[], access?: ProjectAccess, model?: ModelDescriptor) {
  const sources = new Set(canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
  if (canvas.nodes.some(source => sources.has(source.id) && source.data.outputAssets?.some(isTemplateMedia))) return false;
  const snapshot = await captureRunInputs(store, project, canvas, node, access, undefined, model);
  const input = take.recoveryFingerprint ? videoRecoveryInput(snapshot) : fingerprint(snapshot);
  const result = await takeFingerprints(store, project.id, input, assets, access);
  return result.inputFingerprint === (take.recoveryFingerprint ?? take.inputFingerprint);
}

// A reverted setting is only sufficient when the rest of the request and the
// selected files still match. Never download template media during autosave.
export async function clearRevertedSettings(store: ProjectStore, existing: CanvasDocument, canvas: CanvasDocument,
  access: ProjectAccess) {
  if (!store.mediaBatches) return;
  const prior = new Map(existing.nodes.map(node => [node.id, node.data]));
  const reverted = canvas.nodes.filter(node => {
    const previous = prior.get(node.id);
    const take = previous?.takeHistory?.at(previous.activeTakeIndex ?? -1);
    if (!previous || !node.data.stale || !take?.inputFingerprint || changedSettings(node.data, take)) return false;
    // Video edits can revert within one autosave, or the last input reverted may be the prompt.
    return node.type === 'video' ? !isDeepStrictEqual(previous, node.data) : previous.stale && changedSettings(previous, take);
  }).map(node => node.id);
  if (!reverted.length) return;
  const project = await store.getProject(canvas.projectId);
  const { edges } = withReferenceDependencies(canvas, project.entities);
  const candidates = new Set([...reverted, ...findDownstreamNodeIds(edges, reverted)]);
  const verified = new Set<string>();
  for (const node of canvas.nodes) {
    if (!candidates.has(node.id)) continue;
    const data = node.data;
    const previous = prior.get(node.id);
    if (!data.stale || !previous || (!previous.stale && !reverted.includes(node.id)) || data.status !== 'completed' ||
        (node.type !== 'image' && node.type !== 'video') || data.referenceLinks?.length) continue;
    const take = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
    if (!take?.inputFingerprint || !data.outputAssets?.length ||
        take.id !== data.takeHistory?.at(data.activeTakeIndex ?? -1)?.id || changedSettings(data, take)) continue;
    try {
      const sources = new Set(canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
      if (canvas.nodes.some(source => sources.has(source.id) && source.data.outputAssets?.some(isTemplateMedia))) continue;
      const snapshot = await captureRunInputs(store, project, canvas, node, access);
      const result = await takeFingerprints(store, project.id, fingerprint(snapshot), data.outputAssets, access);
      if (result.inputFingerprint === take.inputFingerprint) verified.add(node.id);
    } catch {
      // fail-open: Missing media cannot establish reuse. Keep the warning and allow the save.
    }
  }
  // Matching today's files is insufficient if a stale ancestor will replace them.
  const pending = getStaleNodeIds(canvas.nodes).filter(id => !verified.has(id));
  for (const id of findDownstreamNodeIds(edges, pending)) verified.delete(id);
  for (const node of canvas.nodes) {
    if (verified.has(node.id)) node.data = { ...node.data, stale: false, staleReason: undefined, staleSince: undefined };
  }
}
