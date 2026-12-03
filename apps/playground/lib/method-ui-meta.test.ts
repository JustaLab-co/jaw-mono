import { describe, it, expect } from 'vitest';
import {
  defaultParams,
  filterMethods,
  groupMethods,
  opensDialog,
  methodNeedsAttention,
  splitMethodName,
  type PlaygroundMethod,
} from './method-ui-meta';
import { RPC_METHODS } from './rpc-methods';
import { WAGMI_METHODS } from './wagmi-methods';

const m = (over: Partial<PlaygroundMethod>): PlaygroundMethod => ({
  id: 'x',
  name: 'x',
  method: 'x',
  category: 'account',
  description: '',
  requiresConnection: false,
  ...over,
});

describe('opensDialog', () => {
  it('classifies by RPC method name, so both registries agree', () => {
    // wagmi's connect entry has a different id but the same underlying method
    const coreConnect = RPC_METHODS.find((r) => r.method === 'wallet_connect');
    const wagmiConnect = WAGMI_METHODS.find((r) => r.method === 'wallet_connect');
    expect(coreConnect && opensDialog(coreConnect)).toBe(true);
    expect(wagmiConnect && opensDialog(wagmiConnect)).toBe(true);
    expect(opensDialog(m({ method: 'eth_chainId' }))).toBe(false);
  });
});

describe('filterMethods', () => {
  const methods = [
    m({ id: 'a', name: 'eth_requestAccounts', method: 'eth_requestAccounts', category: 'account' }),
    m({ id: 'b', name: 'eth_chainId', method: 'eth_chainId', category: 'chain' }),
    m({ id: 'c', name: 'personal_sign', method: 'personal_sign', category: 'signing' }),
  ];

  it('matches name and category, case-insensitively', () => {
    expect(filterMethods(methods, 'CHAIN', 'all').map((x) => x.id)).toEqual(['b']);
    expect(filterMethods(methods, 'sign', 'all').map((x) => x.id)).toEqual(['c']);
  });

  it('applies the dialog/silent trigger filter', () => {
    expect(filterMethods(methods, '', 'dialog').map((x) => x.id)).toEqual(['a', 'c']);
    expect(filterMethods(methods, '', 'silent').map((x) => x.id)).toEqual(['b']);
  });

  it('combines query and trigger', () => {
    expect(filterMethods(methods, 'eth', 'dialog').map((x) => x.id)).toEqual(['a']);
  });
});

describe('groupMethods', () => {
  it('groups in canonical category order and drops empty groups', () => {
    const groups = groupMethods(RPC_METHODS);
    expect(groups[0]?.category).toBe('account');
    expect(groups.every((g) => g.items.length > 0)).toBe(true);
    expect(groups.flatMap((g) => g.items)).toHaveLength(RPC_METHODS.length);
  });
});

describe('methodNeedsAttention', () => {
  it('flags connection-gated methods while disconnected', () => {
    const gated = m({ method: 'personal_sign', requiresConnection: true });
    expect(methodNeedsAttention(gated, false)).toBe(true);
    expect(methodNeedsAttention(gated, true)).toBe(false);
  });

  it('flags connect-style methods while already connected', () => {
    const connect = m({ method: 'wallet_connect' });
    expect(methodNeedsAttention(connect, true)).toBe(true);
    expect(methodNeedsAttention(connect, false)).toBe(false);
  });
});

describe('defaultParams', () => {
  it('seeds only the params that declare a default', () => {
    expect(
      defaultParams([
        { name: 'message', type: 'string', label: 'Message', required: true, defaultValue: 'Hello, World!' },
        { name: 'to', type: 'address', label: 'To', required: true },
      ])
    ).toEqual({ message: 'Hello, World!' });
    expect(defaultParams(undefined)).toEqual({});
  });

  it('seeds a real registry method from its own declared defaults', () => {
    const sign = RPC_METHODS.find((m) => m.id === 'personal_sign');
    expect(sign).toBeDefined();
    expect(sign && defaultParams(sign.parameters)).toEqual({ message: 'Hello, World!' });
  });
});

describe('splitMethodName', () => {
  it('splits on the first underscore', () => {
    expect(splitMethodName('wallet_sendCalls')).toEqual({ prefix: 'wallet_', rest: 'sendCalls' });
    expect(splitMethodName('encodeFunctionData')).toEqual({ prefix: '', rest: 'encodeFunctionData' });
  });
});

describe('wallet_startRecovery', () => {
  const start = RPC_METHODS.find((r) => r.method === 'wallet_startRecovery');
  const ACCOUNT = '0x2222222222222222222222222222222222222222';

  it('opens the dialog and runs with no connection', () => {
    expect(start && opensDialog(start)).toBe(true);
    expect(start?.requiresConnection).toBe(false);
  });

  it('sends the account it is given, and an empty envelope without one so the wallet asks', () => {
    expect(start?.buildParams({ account: ACCOUNT }, {})).toEqual([{ account: ACCOUNT }]);
    expect(start?.buildParams({}, { address: ACCOUNT })).toEqual([{}]);
  });

  it('shows the same params in its snippet', () => {
    expect(start?.getCodeSnippet({ account: ACCOUNT })).toContain(`params: [{ account: '${ACCOUNT}' }]`);
    expect(start?.getCodeSnippet({})).toContain('params: [{}]');
  });
});

describe('recovery entries', () => {
  const REQUEST_ID = `0x${'ab'.repeat(32)}`;
  const ACCOUNT = '0x2222222222222222222222222222222222222222';
  const RECOVERY_METHODS = [
    'wallet_setupRecovery',
    'wallet_getRecovery',
    'wallet_cancelRecovery',
    'wallet_startRecovery',
    'wallet_getRecoveryStatus',
    'wallet_approveRecovery',
  ];

  it('has a core entry and a wagmi hook entry for every recovery method', () => {
    for (const method of RECOVERY_METHODS) {
      expect(RPC_METHODS.filter((r) => r.method === method && r.category === 'recovery')).toHaveLength(1);
      expect(WAGMI_METHODS.filter((w) => w.method === method && w.category === 'recovery')).toHaveLength(1);
    }
    expect(WAGMI_METHODS.filter((w) => w.category === 'recovery').map((w) => w.name)).toEqual([
      'useSetupRecovery',
      'useRecovery',
      'useCancelRecovery',
      'useStartRecovery',
      'useRecoveryStatus',
      'useApproveRecovery',
    ]);
  });

  it('opens the dialog for every method but the two reads', () => {
    for (const method of RECOVERY_METHODS) {
      const core = RPC_METHODS.find((r) => r.method === method);
      const read = method === 'wallet_getRecovery' || method === 'wallet_getRecoveryStatus';
      expect(core && opensDialog(core)).toBe(!read);
    }
  });

  it('describes wallet_getRecovery as its two groups: the requests open somewhere and those closed while their approvals are valid', () => {
    for (const entry of [...RPC_METHODS, ...WAGMI_METHODS].filter((x) => x.method === 'wallet_getRecovery')) {
      expect(entry.description).toContain('the requests open somewhere');
      expect(entry.description).toContain('closed while their approvals are valid');
      expect(entry.description).not.toContain('not executed anywhere');
    }
  });

  it.each(['wallet_cancelRecovery', 'wallet_getRecoveryStatus', 'wallet_approveRecovery'])(
    '%s sends the request id it is given, in the envelope and in its snippet',
    (method) => {
      const core = RPC_METHODS.find((r) => r.method === method);
      const wagmi = WAGMI_METHODS.find((w) => w.method === method);
      expect(core?.buildParams({ requestId: REQUEST_ID }, {})).toEqual([{ requestId: REQUEST_ID }]);
      expect(wagmi?.buildParams({ requestId: REQUEST_ID }, {})).toEqual({ requestId: REQUEST_ID });
      expect(core?.getCodeSnippet({ requestId: REQUEST_ID })).toContain(`requestId: '${REQUEST_ID}'`);
      expect(wagmi?.getCodeSnippet({ requestId: REQUEST_ID })).toContain(`requestId: '${REQUEST_ID}'`);
      expect(core?.parameters?.find((p) => p.name === 'requestId')?.required).toBe(true);
      expect(core && defaultParams(core.parameters)).toEqual({});
    }
  );

  it('runs every recovery method but the setup and cancel hooks with no connection', () => {
    const gated = WAGMI_METHODS.filter((w) => w.category === 'recovery' && w.requiresConnection).map((w) => w.name);
    expect(gated).toEqual(['useSetupRecovery', 'useCancelRecovery']);
    expect(RPC_METHODS.filter((r) => r.category === 'recovery' && r.requiresConnection)).toEqual([]);
  });

  it('starts with the wagmi hook the way the provider entry does', () => {
    const start = WAGMI_METHODS.find((w) => w.name === 'useStartRecovery');
    expect(start?.buildParams({ account: ACCOUNT }, {})).toEqual({ account: ACCOUNT });
    expect(start?.buildParams({}, { address: ACCOUNT })).toEqual({});
    expect(start?.getCodeSnippet({ account: ACCOUNT })).toContain(`startRecovery({ account: '${ACCOUNT}' })`);
    expect(start?.getCodeSnippet({})).toContain('startRecovery({})');
  });
});
