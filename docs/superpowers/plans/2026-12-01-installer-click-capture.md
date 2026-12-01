# Installer Click Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep clicks on named Installer controls as element steps across page/window changes while preserving explicit navigation, blank-point and secure-boundary behavior.

**Architecture:** Extend the native pointer hit result with a bounded, structured `hit` containing the exact element identity and screen bounds. Validate it in the capture protocol and carry it through held clicks; the recording engine uses it only when the event window and process match and the point lies inside the element. Cached trees enrich the same identity but never replace it with a post-click target.

**Tech Stack:** Swift/AppKit/Accessibility, TypeScript, Node.js built-in test runner, TypeBox flow validation.

---

### Task 1: Reproduce the named Installer click regression

**Files:**
- Modify: `test/record-v2.test.mjs`
- Reference: `src/record-v2.ts:931-985`, `src/record-v2.ts:3333-3399`

- [ ] **Step 1: Write a failing end-to-end recording regression**

Add a test near the existing held-click tests. Start with a named Installer `继续` click, then a `同意` click in a replacement window. Give `同意` the evidence the helper already observed: `AXButton`, owner `com.apple.installer`, matching pid/window, and `decision: 'gap'`. The replacement focus and the following `安装` click settle it.

```js
test('a named Installer button survives its window replacement', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a named button needs no tree read');
  }, { now: () => NOW });
  const installer = (windowNumber, generation) => ({
    app: 'com.apple.installer', pid: 300, processInstance: NOW,
    windowNumber, windowTitle: '安装aTrust',
  });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW + 100, point: [900, 650], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...installer(51, 1), role: 'AXButton', name: '继续', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW + 200, point: [904, 473], count: 1,
    focusGeneration: 2, secure: false, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...installer(52, 2), role: 'AXButton', name: '同意', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 210, seen: NOW + 210, focusGeneration: 2, secure: false,
    owner: installer(52, 2),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW + 300, point: [900, 650], count: 1,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: { ...installer(52, 2), role: 'AXButton', name: '安装', pressable: true },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'focus_window', 'click', 'click']);
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'button', name: '同意' });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});
```

- [ ] **Step 2: Build and run the regression to verify it fails**

Run:

```bash
npm run build && node --test --test-name-pattern='a named Installer button survives its window replacement' test/record-v2.test.mjs
```

Expected: FAIL; the `同意` step currently has `{ kind: 'point', point: [904, 473] }` and `CLICK_UNPROVEN`.

- [ ] **Step 3: Commit only the failing regression if a checkpoint is useful**

```bash
git add test/record-v2.test.mjs
git commit -m "test(record): reproduce Installer button point fallback"
```

### Task 2: Emit and validate exact native hit evidence

**Files:**
- Modify: `native/pointer-identity.swift`
- Modify: `native/recording-pointer.swift:206-248`
- Modify: `native/recorder.swift:427-525`, `native/recorder.swift:572-642`
- Modify: `test/recording-pointer-tests.swift:352-464`
- Modify: `src/capture-protocol.ts:37-124`, `src/capture-protocol.ts:213-246`, `src/capture-protocol.ts:270-283`
- Test: `test/record-v2.test.mjs`

- [ ] **Step 1: Add failing Swift and protocol tests**

In `testGlobalClickEvidence`, construct an unfocused Installer hit and require both the old scope decision and the new independent hit payload:

```swift
let installerOwner: [String: Any] = [
    "app": "com.apple.installer", "pid": 300, "windowNumber": 52,
    "windowTitle": "安装aTrust", "role": "AXButton", "name": "同意", "pressable": true,
]
let installerHit = PointerIdentity(role: "AXButton", name: "同意")
installerHit.identifier = "agree"
installerHit.bounds = CGRect(x: 850, y: 440, width: 108, height: 66)
var installerEvidence = GlobalPointerEvidence(owner: installerOwner, focusGeneration: 4,
                                               secureEvidence: [], targetMatches: true,
                                               isFocused: false, axOwnerMatches: true)
installerEvidence.hit = installerHit
let installerFields = installerEvidence.fields(forClick: true)
precondition(installerFields["decision"] as? String == "gap")
let hit = installerFields["hit"] as? [String: Any]
precondition(hit?["role"] as? String == "AXButton")
precondition(hit?["name"] as? String == "同意")
precondition(hit?["identifier"] as? String == "agree")
precondition(hit?["bounds"] as? [Int] == [850, 440, 108, 66])
```

Add protocol assertions to the new Installer regression:

```js
const click = parseCaptureEvent({
  kind: 'click', t: 1, seen: 1, focusGeneration: 1, secure: false,
  decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', point: [904, 473],
  owner: {
    app: 'com.apple.installer', pid: 300, processInstance: NOW,
    windowNumber: 52, windowTitle: '安装aTrust', role: 'AXButton', name: '同意',
  },
  hit: { role: 'AXButton', name: '同意', identifier: 'agree', bounds: [850, 440, 108, 66] },
});
assert.deepEqual(click.hit, {
  role: 'AXButton', name: '同意', identifier: 'agree', bounds: [850, 440, 108, 66],
});
assert.throws(() => parseCaptureEvent({
  kind: 'click', t: 1, seen: 1, focusGeneration: 1, secure: false, point: [1, 1],
  hit: { role: 'AXButton', name: 'x', bounds: [0, 0, 0, 10] },
}), { code: 'CAPTURE_PROTOCOL' });
```

- [ ] **Step 2: Run the native and protocol tests to verify failure**

Run:

```bash
npm run build
sh scripts/test-recording-pointer.sh
node --test --test-name-pattern='a named Installer button survives its window replacement' test/record-v2.test.mjs
```

Expected: Swift compilation fails because `identifier`, `bounds` and `hit` do not exist; the JS test fails because the parser drops `hit` and the flow still has a point.

- [ ] **Step 3: Add bounded identity fields to the native data model**

Extend `PointerIdentity` without changing its existing resolver contract:

```swift
struct PointerIdentity: Equatable {
    var role: String
    var name: String?
    var identifier: String?
    var bounds: CGRect?
}
```

Extend `GlobalPointerEvidence` and `fields(forClick:)`:

```swift
struct GlobalPointerEvidence {
    let owner: [String: Any]
    let focusGeneration: Int
    let secureEvidence: [String]
    let targetMatches: Bool
    let isFocused: Bool
    let axOwnerMatches: Bool?
    var menuAction = false
    var hit: PointerIdentity?

    private func hitFields() -> [String: Any]? {
        guard axOwnerMatches == true, targetMatches, secureEvidence.isEmpty,
              let hit, let bounds = hit.bounds,
              bounds.width > 0, bounds.height > 0 else { return nil }
        var fields: [String: Any] = [
            "role": hit.role,
            "bounds": [Int(bounds.origin.x.rounded()), Int(bounds.origin.y.rounded()),
                       Int(bounds.width.rounded()), Int(bounds.height.rounded())],
        ]
        if let name = hit.name, !name.isEmpty { fields["name"] = String(name.prefix(256)) }
        if let identifier = hit.identifier, !identifier.isEmpty {
            fields["identifier"] = String(identifier.prefix(512))
        }
        return fields
    }

    func fields(forClick: Bool) -> [String: Any] {
        // Keep the existing owner/decision/gapCode branches unchanged.
        var fields: [String: Any] = [
            "owner": owner, "focusGeneration": focusGeneration, "secure": !secureEvidence.isEmpty,
        ]
        if forClick, let hit = hitFields() { fields["hit"] = hit }
        // Existing secure/menu/record/navigate/gap decision logic follows unchanged.
        return fields
    }
}
```

In `recorder.swift`, when `axOwnerMatches == true`, read the selected identity element's bounded `AXIdentifier`, `AXPosition` and `AXSize`, and assign them to `PointerIdentity`. If the current identity function selected a named ancestor, return that ancestor's identity and geometry, not the original hit's geometry. Assign the result to `GlobalPointerEvidence.hit`; never fill it from a later tree. Do not increase the existing AX budget or perform a full-tree walk.

- [ ] **Step 4: Add the protocol type and strict parser**

Add to `capture-protocol.ts`:

```ts
export interface CaptureHit {
  role: string;
  name?: string;
  identifier?: string;
  bounds: CaptureBounds;
}

function hitEvidence(value: unknown): CaptureHit | undefined {
  if (value === undefined) return undefined;
  const input = object(value);
  if (typeof input.role !== 'string' || !input.role || input.role.length > 128) {
    fail('hit.role must be a short string');
  }
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 256)) {
    fail('hit.name must be a short string');
  }
  if (input.identifier !== undefined &&
      (typeof input.identifier !== 'string' || !input.identifier || input.identifier.length > 512)) {
    fail('hit.identifier must be a short non-empty string');
  }
  return {
    role: input.role,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.identifier === undefined ? {} : { identifier: input.identifier }),
    bounds: bounds(input.bounds),
  };
}
```

Return the parsed hit only from the `click` branch:

```ts
return {
  ...base, kind: 'click', point: point(input.point, 'point'),
  ...(count === undefined ? {} : { count }),
  ...(button === undefined ? {} : { button }),
  ...(input.hit === undefined ? {} : { hit: hitEvidence(input.hit) }),
};
```

- [ ] **Step 5: Run focused tests and commit**

Run:

```bash
npm run build && sh scripts/test-recording-pointer.sh && node --test --test-name-pattern='a named Installer button survives its window replacement' test/record-v2.test.mjs
```

Expected: native/protocol assertions pass; the flow assertion may still fail until Task 3.

```bash
git add native/pointer-identity.swift native/recording-pointer.swift native/recorder.swift src/capture-protocol.ts test/recording-pointer-tests.swift test/record-v2.test.mjs
git commit -m "feat(record): carry exact pointer hit evidence"
```

### Task 3: Turn proven held clicks into element steps

**Files:**
- Modify: `src/record-v2.ts:234-258`, `src/record-v2.ts:931-985`, `src/record-v2.ts:3333-3399`
- Test: `test/record-v2.test.mjs`

- [ ] **Step 1: Expand the failing test to include hit evidence and safety cases**

Set the `同意` event's hit to:

```js
hit: { role: 'AXButton', name: '同意', bounds: [850, 440, 108, 66] },
```

Add tests proving all of these:

```js
// A point outside the reported bounds must not use the identity.
hit: { role: 'AXButton', name: '同意', bounds: [100, 100, 20, 20] }
// Expected: the existing point fallback, not an element step.

// A nameless, identifier-less hit cannot address one control.
hit: { role: 'AXGroup', bounds: [850, 440, 108, 66] }
// Expected: the existing point fallback.

// Legacy gap evidence with no hit and a next-generation focus remains activation-only.
// Expected: activate_app/focus_window, no invented click.

// secure: true must enter the existing secure path, not become a normal element click.
```

- [ ] **Step 2: Run tests to verify the new cases fail only where intended**

Run:

```bash
npm run build && node --test --test-name-pattern='Installer|held click|activation' test/record-v2.test.mjs
```

Expected: the proven `同意` test fails on its point target; out-of-bounds, anonymous, activation-only and secure cases pass unchanged.

- [ ] **Step 3: Implement a narrow evidence validator and carry it in HeldClick**

Import `CaptureHit` and add `target?: ElementLocator` to `HeldClick`. Add a helper that accepts only same-event, geometrically consistent evidence:

```ts
private hitTarget(
  binding: WindowBinding,
  event: Extract<CaptureEvent, { kind: 'click' }>,
): ElementLocator | undefined {
  const hit: CaptureHit | undefined = event.hit;
  const owner = event.owner;
  if (!hit || event.secure || event.focus?.secure) return undefined;
  if (!owner?.app || !owner.pid || owner.windowNumber === undefined) return undefined;
  if (binding.app !== owner.app || binding.pid !== owner.pid) return undefined;
  if (binding.windowNumber !== owner.windowNumber) return undefined;
  if ((binding.processInstance ?? 0) !== (owner.processInstance ?? 0)) return undefined;
  const [x, y, width, height] = hit.bounds;
  if (!contains({ x, y, width, height }, event.point)) return undefined;
  const role = snapshotRole(hit.role);
  const name = nativeLabel(hit.name);
  const identifier = nativeLabel(hit.identifier);
  if (scopeRoles.has(role) || (!name && !identifier)) return undefined;
  return {
    kind: 'element', role,
    ...(name === undefined ? {} : { name }),
    ...(identifier === undefined ? {} : { identifier }),
  };
}
```

At the start of `onClick`, calculate this once from the click event. Store it in `pendingGapClick.target`. Do not change focus-generation, right-click or secure decisions.

- [ ] **Step 4: Use the held target before the point fallback**

In `flushPendingGap`, after the `settledLookup` call, use the held target before the generic target:

```ts
const target: ClickTarget | undefined = pending.target ?? settled.target ?? {
  kind: 'point', point: pending.point,
};
if (pending.target) {
  this.ensureScope(pending.binding);
  this.warn('CLICK_NAMED_FROM_NATIVE_HIT',
    'A click across a window change kept the element the helper hit at click time');
}
```

Preserve the `settled.nothing` early return only when there is no proven native target. Push exactly one click, with the existing scope and last-click bookkeeping. Enrich the element with `completeFromCache` only if that cached tree resolves the same role/name/identifier and still covers the click point; otherwise keep the native identity unchanged.

- [ ] **Step 5: Run all recording tests and commit**

Run:

```bash
npm run build && node --test test/record-v2.test.mjs && sh scripts/test-recording-pointer.sh
```

Expected: PASS. Existing activation-only, right-click, secure and conflicting-generation tests remain unchanged and green.

```bash
git add src/record-v2.ts test/record-v2.test.mjs
git commit -m "fix(record): keep proven Installer button clicks"
```

### Task 4: Prove the full capture and authorization sequence

**Files:**
- Modify: `test/record-v2.test.mjs`
- Modify: `docs/support-matrix.md`
- Modify: `design/global-recording.md`

- [ ] **Step 1: Add one integrated regression for the Installer sequence**

Feed this ordered sequence through `parseCaptureEvent` and `GlobalRecording`: `继续` → replacement-window `同意` with a proven hit and gap decision → `安装` → secure `取消` → post-secure `关闭`. Assert the exact step kinds and targets, no `CAPTURE_SCOPE_UNVERIFIED` for `同意`, no秘密文本, and `flowV2Check.Check(flow) === true`. Also assert that a deliberate blank-window click remains a point with its warning.

- [ ] **Step 2: Run the integrated test before documentation changes**

Run:

```bash
npm run build && node --test --test-name-pattern='Installer' test/record-v2.test.mjs
```

Expected: PASS from the implementation in Tasks 2-3; if it fails, fix the specific evidence classification before changing documentation.

- [ ] **Step 3: Update the evidence and warning documentation**

Document `hit` as click-time, bounded evidence independent of `decision`; state that an owner-matched hit with bounds covering the point survives a window replacement. Document `CLICK_NAMED_FROM_NATIVE_HIT` and reiterate that anonymous/out-of-bounds/secure evidence never becomes a normal button step. Do not claim blank points are gone.

- [ ] **Step 4: Run all automated verification**

Run:

```bash
npm test && npm run build && sh scripts/test-recording-pointer.sh && sh scripts/test-recording-hotkeys.sh
```

Expected: all commands exit 0. Record actual results; do not claim a real-recording pass yet.

- [ ] **Step 5: Commit the verified fix**

```bash
git add test/record-v2.test.mjs docs/support-matrix.md design/global-recording.md
git commit -m "test(record): cover Installer authorization click sequence"
```

### Task 5: Validate with the packaged recorder

**Files:**
- Modify only if a verified defect requires a follow-up: files named by that defect's failing regression
- Output: a new recording under `~/.cuekeeper/recordings/`

- [ ] **Step 1: Build and package the actual native helper**

Run the repository's normal recorder and App packaging commands, ensuring the installed app used by the workbench is the one containing this branch's helper:

```bash
npm run build && npm run build:recorder && npm run app:package
```

Expected: exit 0 and a newly packaged `CueKeeper.app`. Do not overwrite a user's installed app without explicit confirmation; report the package output path first.

- [ ] **Step 2: Perform a user-confirmed real recording**

Ask the user to record `继续 → 同意 → 安装 → 授权/取消 → 关闭` using the newly packaged app. Do not drive the real Installer or submit a password autonomously.

- [ ] **Step 3: Inspect the resulting flow and warnings**

Assert that `同意` and every other named control have `target.kind === 'element'`; inspect any remaining point to determine whether it was genuinely blank. Check the record warnings and absence of tap interruptions. If a defect remains, add its minimal failing event/tree fixture before another code change.

- [ ] **Step 4: Report verified results and limitations**

State the tested flow path, exact step targets, test commands and any real-world case not exercised. Do not claim every possible macOS click is guaranteed by tests; the enforced invariant is that every captured click is explicitly classified and no proven control is silently reduced to a point.
