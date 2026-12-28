import { tmpdir } from 'node:os';
import path from 'node:path';

export const LEDGER_DIR = path.join(tmpdir(), 'callerproof-dashboard-e2e');
export const RUN_ID = '11111111-2222-4333-8444-555555555555';
export const SCRIPT = '</script><script>window.__pwned=1</script>';

export const OPEN_PORT = 3299;
export const LOCKED_PORT = 3298;
export const TOKEN = 'e2e-only-token';
