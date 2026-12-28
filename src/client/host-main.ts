import { HostEngine } from './core/host.ts';
import { loadIdentity } from './core/keystore.ts';

const engine = new HostEngine(window.desk!.host!, await loadIdentity('host'));
await engine.start();
