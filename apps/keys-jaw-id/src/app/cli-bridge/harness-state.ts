/** Shared by the bridge tests. No imports, so a `vi.mock` factory can load it without a cycle. */
export type RpcArgs = { method: string; params: unknown[] };

export const created = {
  appNames: [] as string[],
  configs: [] as Record<string, unknown>[],
  handlerOptions: [] as unknown[],
  dismissed: 0,
  /** Whether a dismissed dialog stays open because the owner is buying. */
  buying: false,
  session: 's1',
  /** The whole query when a test opens the page at another URL than a session link. */
  query: null as string | null,
  /** The route params, for the short link page. */
  params: {} as Record<string, string>,
  /** The opener's country the server page hands the bridge. */
  country: undefined as string | undefined,
  request: (async () => null) as (args: RpcArgs) => Promise<unknown>,
};

export const navigationMock = {
  useSearchParams: () => new URLSearchParams(created.query ?? `session=${created.session}&relay=ws://relay.test`),
  useParams: () => created.params,
};

export const uiMock = {
  ReactUIHandler: class {
    constructor(options?: unknown) {
      created.handlerOptions.push(options);
    }
    dismiss() {
      created.dismissed += 1;
      return created.buying;
    }
    tickEnded() {
      return Promise.resolve();
    }
  },
};

export const coreMock = (original: object) => ({
  ...original,
  JAW: {
    create: (config: { appName: string }) => {
      created.appNames.push(config.appName);
      created.configs.push(config);
      return { provider: { request: (args: RpcArgs) => created.request(args) } };
    },
  },
});
