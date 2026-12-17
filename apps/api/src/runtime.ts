/** Provider-neutral long-lived process entrypoint. */

import 'dotenv/config';
import { buildInfoTags, getReleaseIdentity } from '../../../packages/common/src/build-info';
import { createLogger } from '../../../packages/common/src/logger';
import './server';

const logger = createLogger('runtime');

logger.info('MedComm runtime entrypoint loaded', {
  ...getReleaseIdentity(),
  configVersion: buildInfoTags().configVersion,
  runtimeProfile: process.env.MEDCOMM_RUNTIME_PROFILE || 'default',
});
