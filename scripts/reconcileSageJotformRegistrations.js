#!/usr/bin/env node
// Run only within the exact approved AIMS runtime. No submissions or recipients
// read, no callbacks sent and no old registrations removed. Plan is read-only.
import '../config/loadEnv.js';
import { loadCommsHubConfig } from '../services/comms-hub/config.js';
import { reconcileSageJotformRegistrations } from '../services/comms-hub/domain/sageJotformRegistration.js';

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--apply-canonical-sage')) throw Object.assign(new Error(), { code: 'registration_scope_invalid' });
  const config = loadCommsHubConfig(process.env, { requireEnabled: true });
  const result = await reconcileSageJotformRegistrations({ apiBaseUrl: config.jotformApiBaseUrl, apiKey: config.jotformApiKey,
    healthToken: process.env.AIMS_SAGE_HEALTH_TOKEN, apply: args.length === 1 });
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const code = /^registration_[a-z_]{1,70}$/.test(error?.code || '') ? error.code : 'registration_uncertain_read_again';
  process.stdout.write(JSON.stringify({ ok: false, code }) + '\n');
  process.exitCode = 1;
}
