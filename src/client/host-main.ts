import { HostEngine } from './core/host.ts';
import { hostIdentity } from './core/keystore.ts';

const engine = new HostEngine(window.desk!.host!, await hostIdentity(await window.desk!.host!.key()));
await engine.start();
