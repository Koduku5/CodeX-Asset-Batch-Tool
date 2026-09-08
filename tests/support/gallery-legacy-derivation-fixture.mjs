// Historical fixture writer ONLY. Production service accepts saved main-image
// presets; this helper materializes pre-ticket-10 records to exercise read,
// settlement, repair and recovery compatibility without reopening public writes.
import { createGalleryRevisionService } from '../../src/server/gallery-revision-service.mjs';
import { createGalleryProductDerivation } from '../../src/server/gallery-product-derivation.mjs';
import { createGalleryDerivationBatchService } from '../../src/server/gallery-derivation-batch-service.mjs';
import { createGalleryRevisionSelection } from '../../src/server/gallery-revision/selection.mjs';
import { requireProjectId, requireImageIds, fail } from '../../src/server/gallery-revision/contracts.mjs';
import { identifyCanonicalProjectRoot } from '../../src/server/gallery/path-safety.mjs';
import { createImageRevisionQueueItems } from '../../engine/scripts/lib/image-revision/queue-contracts.mjs';
import { readImageRevisionQueue, enqueueImageRevisionBatch } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { createRevisionBatchId } from '../../engine/scripts/lib/image-revision/constants.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';

export function createHistoricalDerivationFixture(options) {
  const service = createGalleryRevisionService(options);
  const resolveRoot = async (projectId) => {
    const resolved = await options.resolveProjectRoot(projectId);
    const projectRoot = typeof resolved === 'string' ? resolved : resolved.rootPath;
    const identity = await (options.identifyProjectRoot ?? identifyCanonicalProjectRoot)(projectRoot);
    return identity;
  };
  const product = createGalleryProductDerivation({ assertProjectId: requireProjectId, normalizeImageIds: requireImageIds,
    resolveSelection: createGalleryRevisionSelection({ materializeProjectRuntime: options.materializeProjectRuntime,
      resolveRoot, galleryService: options.galleryService }).resolveSelection,
    resolveDurableQueue: async (id) => { const project = await resolveRoot(id); return { project, queue: await (options.readQueue ?? readImageRevisionQueue)(getImageRevisionPaths(project.projectRoot)) }; },
    enqueueBatch: options.enqueueBatch ?? enqueueImageRevisionBatch, makeBatchId: options.makeBatchId ?? createRevisionBatchId,
    galleryService: options.galleryService, fail });
  const batches = createGalleryDerivationBatchService({ resolveProject: resolveRoot, galleryService: options.galleryService,
    fail, supervisor: options.supervisor, submitItem: options.derivationSubmitItem,
    prepareItem: async (request, identity) => (await createImageRevisionQueueItems(await product.prepareDerivation(request, identity))).items[0] });
  const admitted = (fn) => (input) => (options.withCreationAdmission ?? ((_id, run) => run()))(input.projectId, () => fn(input));
  return { ...service, createDerivation: admitted(product.createDerivation), createDerivationBatch: admitted(batches.create),
    listDerivationBatches: batches.list, controlDerivationBatch: batches.control, reconcileDerivationBatches: batches.reconcile,
    listDerivationPresets: product.listDerivationPresets };
}

