import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

// A tiny protocol fixture for the Swift driver adapter. It never touches the
// desktop; each request is answered from one fixed window tree.
const window = {
  id: 'w-1', title: 'Test', pid: 100, process_instance: 100,
  bounds: { x: 100, y: 100, width: 400, height: 300 },
  is_focused: true, minimized: false,
};
const tree = {
  role: 'window', name: 'Test', bounds: window.bounds, states: [], children: [{
    role: 'button', name: 'OK', ref_id: '@w1:e1', states: [],
    bounds: { x: 120, y: 120, width: 80, height: 30 }, children: [],
  }],
};
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  const request = JSON.parse(line);
  const reply = data => process.stdout.write(JSON.stringify({ id: request.id, ok: true, data }) + '\n');
  const fail = (code, message) =>
    process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code, message } }) + '\n');
  switch (request.command) {
    case 'version': reply({ version: '0.1.0', protocol: 1 }); break;
    case 'list-windows': reply({ windows: [window], complete: true }); break;
    case 'list-apps': reply({ apps: [{ pid: 100, bundle_id: 'com.test', name: 'Test' }], complete: true }); break;
    case 'list-displays': reply({ displays: [{ id: '1', is_primary: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } }] }); break;
    case 'snapshot': reply({ app: 'Test', window: { id: 'w-1', title: 'Test' }, complete: true, snapshot_id: 'fake', ref_count: 1, tree }); break;
    case 'get': reply(request.args.property === 'visible' ? { applicable: true, result: true } : { value: 'hello' }); break;
    case 'click':
    case 'semantic-click':
    case 'press':
    case 'type':
    case 'focus':
    case 'set-value':
    case 'focus-window': reply({ delivery: 'delivered_verified', focused: { id: 'w-1', title: 'Test' } }); break;
    case 'hit-test':
      if (request.args.x === 260) fail('WINDOW_NOT_FOUND', 'window has no accessibility element');
      else reply({
        inside: !(request.args.x === 250 && request.args.y === 250),
        role: 'button', name: 'OK', hitWindow: { title: 'Test', number: 1 },
      });
      break;
    case 'point-click':
    case 'point-move':
    case 'point-wheel':
    case 'drag': reply({ delivery: 'delivered_unverified' }); break;
    case 'screenshot': {
      // The file holds the request arguments, so the adapter test can prove
      // what the driver was asked without a second round trip. The adapter
      // itself only moves bytes; PNG decoding is the assertion's job.
      writeFileSync(request.args.path, JSON.stringify(request.args));
      reply({ path: request.args.path, width: 1, height: 1 });
      break;
    }
    case 'shutdown': reply({ shutdown: true }); process.exit(0);
    default: fail('UNSUPPORTED', request.command); break;
  }
}
