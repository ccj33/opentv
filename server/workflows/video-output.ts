import videoErrorCopy from '../../shared/video-error-copy.json' with { type: 'json' };
import { inputImageCode } from '../../shared/content-policy.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { expiredVideoSubmission, requestedVideoSettings } from '../../shared/video-order-inputs.ts';
import { MediaNodeBusyError, VideoPendingError } from '../providers/errors.ts';
import type { ProviderGatewayLike } from './executor.ts';
import type { AssetRef, CanvasDocument, CanvasNode, CanvasNodeData, NodeTake, VideoOrder, WorkflowJob } from '../../shared/types.ts';
import { emitEvent } from '../events.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import { captureRunInputs, fingerprint, takeFingerprints } from './run-review.ts';
import { videoRecoveryInput } from './video-batch.ts';
import { changedSettings } from './node-status.ts';
import { ffmpegMedia } from '../media/ffmpeg.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { GeneratedMediaOutput } from './execution-provider.ts';
import { ExecutionReceipt } from './execution-guard.ts';
import { clearFailedVideoReceipt, finishInterruptedBatch } from './receipt-protection.ts';

export function extFromMime(mimeType: string | undefined, fallbackExt: string): string {
  if (!mimeType) return fallbackExt;
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('ogg')) return '.ogg';
  return fallbackExt;
}

export async function saveVideoOutputs(
  store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  take: Pick<NodeTake, 'modelId' | 'prompt' | 'durationSec'>, outputs: GeneratedMediaOutput[],
) {
  const savedRefs: AssetRef[] = [];
  let measured = false;
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const ext = extFromMime(out.mimeType, '.mp4');
    const saved = await store.saveAssetBuffer(projectId, {
      buffer: out.buffer,
      filename: out.filename || `${nodeId}-${i + 1}${ext}`,
      kind: 'video',
      category: 'video',
      role: 'clip',
      mimeType: out.mimeType,
      canvasId,
      nodeId,
      model: take.modelId,
      prompt: take.prompt,
      source: 'generated',
      durationSec: take.durationSec,
    });
    let emittedAsset = saved;
    try {
      const abs = await store.resolveAssetAbsolutePath(
        projectId,
        saved.relativePath,
      );
      const probe = await ffmpegMedia.probeMedia(abs);
      const enriched = await store.registerExistingAsset(
        projectId,
        saved.relativePath,
        {
          ...saved,
          durationSec: probe.hasVideo && probe.durationSec > 0 ? probe.durationSec : take.durationSec,
          width: probe.width || undefined,
          height: probe.height || undefined,
        },
      );
      if (i === 0) measured = probe.hasVideo && probe.durationSec > 0;
      emittedAsset = enriched;
      savedRefs.push(toAssetRef(enriched));
    } catch {
      savedRefs.push(toAssetRef(saved));
    }
    emitEvent({
      type: 'assets:updated',
      projectId,
      canvasId,
      payload: { asset: emittedAsset },
    });
  }
  return { outputAssets: savedRefs, outputMetadataSource: measured ? 'file' as const : undefined };
}

async function recoveredInput(store: ProjectStore, projectId: string, order: VideoOrder,
  requested: ReturnType<typeof requestedVideoSettings>, access?: ProjectAccess) {
  const batch = order.batch;
  // An unchanged spec needs no substitution, even if an edit changed the draft's key order.
  const stored = batch?.submittedFingerprint ?? (batch && requested && requested.durationSec === order.take.durationSec &&
    requested.resolution === order.take.resolution?.trim().toLowerCase() ? batch.inputFingerprint : undefined);
  if (order.recoveryInput && requested) return { input: stored, recoveryInput: order.recoveryInput, requested };
  // Older orders include the label in the draft fingerprint. Only derive a
  // label-independent comparison from a draft we can still verify.
  try {
    const project = await store.getProject(projectId);
    const canvas = await store.readCanvas(project, order.canvasId);
    const node = canvas.nodes.find(item => item.id === order.nodeId);
    // A legacy single receipt cannot verify a multi-output draft.
    if (!node || (!batch && (node.data.batchCount ?? 1) > 1)) return;
    const snapshot = await captureRunInputs(store, project, canvas, node, access);
    const recoveryInput = videoRecoveryInput(snapshot, order.take);
    if (!batch) return { input: undefined, recoveryInput, requested };
    // Verify the draft before overlaying the take in the canvas's current key order.
    // A resolution edit can precede duration when both were originally omitted.
    const matches = (inputs: typeof snapshot.inputs) => fingerprint({ ...snapshot, inputs }) === batch.inputFingerprint;
    if (!requested && matches(snapshot.inputs)) {
      const { durationSec, resolution } = node.data;
      return { input: stored, recoveryInput, requested: { durationSec, resolution: resolution?.trim().toLowerCase() } };
    }
    const effective = () => ({ input: stored ?? fingerprint(snapshot, order.take), recoveryInput, requested });
    if (matches({ ...snapshot.inputs, durationSec: undefined, resolution: undefined })) return effective();
    if (matches(snapshot.inputs)) return effective();
    // Legacy keys default omitted duration to five and lowercase resolution (including 4K).
    // Only the original fingerprint can distinguish these representations from edits.
    if (requested && order.take.durationSec !== undefined && order.take.resolution !== undefined) {
      const durations = requested.durationSec === 5 ? [5, undefined] : [requested.durationSec];
      const resolutions = requested.resolution ? [requested.resolution, requested.resolution.toUpperCase()] : [undefined];
      for (const durationSec of durations) {
        for (const resolution of resolutions) {
          if (matches({ ...snapshot.inputs, durationSec, resolution })) return effective();
        }
      }
    }
  } catch {
    // fail-open: unavailable inputs must not prevent delivery of the original result.
  }
}

export async function prepareRestoredVideo(store: ProjectStore, projectId: string, order: VideoOrder,
  result: Pick<NodeTake, 'outputAssets' | 'outputMetadataSource' | 'inputFingerprint'>,
  { prior, historyOnly }: { prior?: AssetRef[]; historyOnly: boolean }, access?: ProjectAccess) {
  const combine = (assets?: AssetRef[]) => prior && assets?.length === 1 ? [...prior, ...assets] : assets;
  const outputs = combine(result.outputAssets);
  // Bind complete outputs to the dispatch snapshot, never to edits made while polling.
  const batch = order.batch;
  const key = requestedVideoSettings(order);
  const unknown = !key && !batch?.submittedFingerprint;
  let requested: Pick<CanvasNodeData, 'durationSec' | 'resolution'> | undefined = key;
  let fingerprints: Pick<NodeTake, 'inputFingerprint' | 'outputDigest' | 'draftFingerprintOnly' | 'recoveryFingerprint'> | undefined;
  if (!historyOnly && !result.inputFingerprint && !order.take.inputFingerprint && outputs?.length &&
      (!batch || (batch.inputFingerprint && batch.index + 1 === batch.total && outputs.length === batch.total))) {
    // With neither request record, a matching draft cannot establish what was dispatched.
    const recovered = unknown ? undefined : await recoveredInput(store, projectId, order, key, access);
    requested = recovered?.requested;
    const input = recovered?.input ?? batch?.inputFingerprint;
    if (input || recovered?.recoveryInput) {
      fingerprints = await takeFingerprints(store, projectId, input, outputs, access, recovered?.recoveryInput)
        // fail-open: an unreadable file disables reuse without preventing recovery.
        .catch(() => undefined);
      if (!batch) fingerprints = { recoveryFingerprint: fingerprints?.recoveryFingerprint };
    }
    if (!recovered || (batch && !recovered.input)) fingerprints = { ...fingerprints, draftFingerprintOnly: true };
  }
  return ({ data }: CanvasNode): Partial<CanvasNodeData> => {
    const history = data.takeHistory ?? [];
    const index = history.findIndex(take => take.id === order.take.id);
    const existing = history[index];
    // Another recovery may have committed a different file while we saved ours.
    const outputAssets = combine(existing?.outputAssets ?? result.outputAssets);
    const verified = fingerprints && !existing?.inputFingerprint && outputs?.length === outputAssets?.length &&
      outputs?.every((ref, i) => ref.id === outputAssets?.[i].id && ref.relativePath === outputAssets[i].relativePath &&
        ref.sourceProjectId === outputAssets[i].sourceProjectId) ? fingerprints : undefined;
    const takeHistory = index < 0
      ? [...history, { ...order.take, ...verified, outputMetadataSource: result.outputMetadataSource, outputAssets }]
      : outputAssets === existing.outputAssets && !verified ? history : history.with(index, { ...existing, ...verified, outputAssets });
    if (historyOnly) return {
      takeHistory, errorCode: data.errorCode, batchWarning: data.batchWarning,
      // Older canvases implicitly select the last take before the append.
      ...(index < 0 && history.length > 0 && data.activeTakeIndex === undefined && { activeTakeIndex: history.length - 1 }),
    };
    // Without a verified submission, restore the recorded take as older clients did.
    const draftOnly = unknown || takeHistory.at(index)?.draftFingerprintOnly;
    const { durationSec, resolution } = order.take;
    const settings: Pick<CanvasNodeData, 'durationSec' | 'resolution'> = {};
    if (durationSec !== undefined && !order.compatible?.protocol.endsWith('-upscale') &&
        (draftOnly || data.durationSec === undefined || data.durationSec === requested?.durationSec)) settings.durationSec = durationSec;
    if (resolution !== undefined && (draftOnly || data.resolution === undefined ||
        data.resolution.trim().toLowerCase() === requested?.resolution)) settings.resolution = resolution;
    const stale = !draftOnly && changedSettings({ ...data, ...settings }, order.take);
    return {
      ...settings,
      outputAssets,
      takeHistory, activeTakeIndex: index < 0 ? history.length : index, lastCostUsd: order.take.costUsd,
      videoOrderCheck: undefined, errorMessage: undefined, stale,
      ...(!stale && { staleReason: undefined, staleSince: undefined }),
    };
  };
}

// An ownership change can make setNodeStatus skip its write without throwing.
export function deliveredVideoTake(canvas: CanvasDocument, order: VideoOrder, requireOutput = true) {
  const take = canvas.nodes.find(n => n.id === order.nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
  if (requireOutput && !take?.outputAssets?.length) throw new MediaNodeBusyError();
  return take;
}

export async function recordVideoOrder(store: ProjectStore, projectId: string, order: VideoOrder) {
  const save = () => store.addProjectCost(projectId, order.take.costUsd ?? 0, order);
  const project = await save().catch(error => {
    if (!order.batch || !order.taskId || order.status !== 'pending' ||
        !['EBUSY', 'ELOCKED', 'EIO', 'EMFILE', 'EPERM'].includes(error?.code)) throw error;
    return save();
  });
  if (order.batch && (order.supersededBy || (order.batch.replaces && order.taskId))) {
    const receipt = new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId);
    await finishInterruptedBatch(project, receipt, order.canvasId, order.nodeId);
  }
  if (order.status === 'failed' && order.taskId) {
    await clearFailedVideoReceipt(project, order);
  }
  emitEvent({ type: 'project:updated', projectId, payload: { project } });
}

// An attached take and a newly downloaded take share the same delivery path.
// Only a manual single-node run may replay a submission without a task ID.
export async function loadVideoResult(store: ProjectStore, projectId: string, order: VideoOrder,
  recover: NonNullable<ProviderGatewayLike['recoverVideo']>, task: WorkflowJob['videoTask'], manual: boolean, signal?: AbortSignal, locale?: string,
): Promise<{ attached?: NodeTake; buffer?: Buffer; failureMessage?: string }> {
  const { canvasId, nodeId } = order;
  if (order.batch && !order.taskId) {
    if (task?.taskId && task.workspaceId === order.workspaceId) {
      order.taskId = task.taskId;
      delete order.batch.requestBody;
      await recordVideoOrder(store, projectId, order);
    } else if (store.mediaBatches && expiredVideoSubmission(order)) {
      throw new VideoPendingError('', 'needs_reconciliation', { orderId: order.id, nodeId });
    } else if (!manual || !store.mediaBatches) throw new NodeValidationError('Check the original video submission before retrying.');
  }
  if (order.batch && (order.status === 'succeeded' || order.status === 'saved')) {
    const canvas = await store.getCanvas(projectId, canvasId);
    const attached = canvas.nodes.find(n => n.id === nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
    if (attached?.outputAssets?.length) return { attached };
    if (order.status === 'saved') throw new NodeValidationError('Check the saved video in project assets.');
  }
  let failureMessage: string | undefined;
  const buffer = await recover(order, async (status, cost, upscaleNeedsReview, message) => {
    if (upscaleNeedsReview) order.take.upscaleNeedsReview = true;
    failureMessage = message;
    if (message === inputImageCode) order.waitTimedOut = undefined;
    order.status = status;
    order.actualCostUsd = cost;
    order.take.costUsd = cost ?? order.take.costUsd;
    await recordVideoOrder(store, projectId, order);
    if (status === 'failed' && order.batch && !order.taskId) {
      await clearFailedVideoReceipt(await store.getProject(projectId), order);
      failureMessage = videoErrorCopy.videoSubmissionRefused[(await store.creationNames(locale)).locale];
    }
  }, signal);
  return { buffer, failureMessage };
}

export function intermediateTake(existing: CanvasNode, take: NodeTake, total: number) {
  const history = existing.data.takeHistory ?? [];
  return { takeHistory: [...history, take], activeTakeIndex: history.length, outputAssets: take.outputAssets, lastCostUsd: total };
}
