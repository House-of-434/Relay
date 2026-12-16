// What a signed-in member may read from the model catalog. The full
// /api/instances payload is for the operator's Settings screen: it carries
// CLI paths, account directories and every configured engine. Members get
// the Claude models they can run, with those host details removed.
import type { EngineInstall, ModelCatalog, ProviderSnapshot } from "./contracts.ts";

interface ClientModelInstance {
  driverKind: string;
  snapshot: ProviderSnapshot;
  models: ModelCatalog;
  cli?: string;
  cliDefault?: string;
  cliCandidates?: string[];
  claudeAccount?: {
    configDir: string;
    signInCommand: string;
    signInShell: "powershell" | "sh";
    isDefault: boolean;
  };
  install?: EngineInstall;
}

/** Claude-only, host-path-free view of the provider instances. */
export function clientModelInstances<T extends ClientModelInstance>(instances: readonly T[]) {
  return instances.flatMap((instance) => {
    if (instance.driverKind !== "claudeAgent") return [];
    const {
      cli: _cli,
      cliDefault: _cliDefault,
      cliCandidates: _cliCandidates,
      claudeAccount,
      ...rest
    } = instance;
    const { account: _account, reason: _reason, update: _update, ...snapshot } = instance.snapshot;
    return [{
      ...rest,
      ...(instance.install ? { install: { ...instance.install, signInCommand: undefined } } : {}),
      ...(claudeAccount ? { claudeAccount: { ...claudeAccount, configDir: "", signInCommand: "" } } : {}),
      snapshot,
      models: {
        ...instance.models,
        options: instance.models.options.filter((option) => !option.custom),
      },
    }];
  });
}
