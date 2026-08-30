import { dirname, join, relative } from 'node:path';

import { projectPath } from './path-safety.mjs';

const siblingPath = (context, output, name) => projectPath(
  context.projectRoot,
  relative(context.projectRoot, join(dirname(output.absolute), name)).replaceAll('\\', '/')
);

export const initialLifecyclePublicationPaths = ({
  context,
  output,
  deletionId,
  groupId,
  reservationToken
}) => {
  const token = `${deletionId}.${groupId.slice(4, 20)}`;
  return Object.freeze({
    candidate: siblingPath(
      context, output, `.${token}.${reservationToken}.gallery-lifecycle.tmp`
    ),
    backup: siblingPath(
      context, output, `.${token}.${reservationToken}.gallery-lifecycle.previous`
    )
  });
};

export const resetLifecycleCandidatePath = ({
  context,
  output,
  deletionId,
  reservationToken
}) => siblingPath(
  context,
  output,
  `.${deletionId}.${reservationToken}.gallery-lifecycle.tmp`
);

export const lifecycleRetractionPaths = ({ context, output, deletionId, groupId }) => {
  const createPath = (kind) => siblingPath(
    context,
    output,
    `.${deletionId}.${groupId.slice(4, 20)}.${kind}.gallery-lifecycle.retract`
  );
  return Object.freeze({ output: createPath('output'), backup: createPath('backup') });
};
