#!/usr/bin/env node
// Exact provider registration GETs only. No callback event, write, or raw URL.
import '../config/loadEnv.js';
import { loadCommsHubConfig } from '../services/comms-hub/config.js';
import { ZernioInboxClient } from '../services/comms-hub/clients/zernioInboxClient.js';
import { planZernioRegistrations } from '../services/comms-hub/domain/sageZernioRegistration.js';
try {
  if (process.argv.length !== 2) throw new Error('unexpected arguments');
  const config = loadCommsHubConfig(process.env, { requireEnabled: true });
  const zernio = { meta: new ZernioInboxClient(config, 'meta'), video: new ZernioInboxClient(config, 'video') };
  const result = await planZernioRegistrations({ config, zernio });
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
} catch {
  process.stdout.write(JSON.stringify({ ok: false, code: 'zernio_registration_plan_unverified' }) + '\n');
  process.exitCode = 1;
}
