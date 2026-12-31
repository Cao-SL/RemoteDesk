import { HostEngine } from './core/host.ts';
import { hostIdentity } from './core/keystore.ts';

setInterval(() => window.desk!.host!.alive(), 5000);
window.desk!.host!.alive();
const engine = new HostEngine(window.desk!.host!, await hostIdentity(await window.desk!.host!.key()));
await engine.start();
