/**
 * Adding a template is not one edit. A template type has to be threaded through the
 * picker, the two prompts it wants skipped, the non-interactive `--yes` path, the
 * final fallbacks, and the plopfile actions. Miss one and the CLI still runs — it
 * just quietly asks for a wallet provider the template has no use for, or writes no
 * files at all.
 *
 * These tests generate real projects into a temp directory and assert on the output,
 * so they fail on a missed edit rather than on a changed line number.
 */

import { spawnSync } from "child_process";
import fs from "fs-extra";
import os from "os";
import path from "path";

const repoRoot = path.resolve(__dirname, "..", "..");

interface Generated {
  projectPath: string;
  stderr: string;
}

/**
 * Drive the CLI the way a user does, as a subprocess, rather than importing the
 * generator. The source is ESM and several of its dependencies (chalk, ora) are
 * ESM-only, which Jest cannot load in-process without switching the whole runner
 * over. Running it through `tsx` sidesteps that and tests the real entry point.
 */
function generateWith(
  templateType: string,
  name: string,
  extraArgs: string[] = []
): Generated {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "composer-test-"));
  // spawnSync rather than execFileSync: a diagnostic printed to stderr is part
  // of what these tests assert on, and execFileSync only hands back stdout.
  const run = spawnSync(
    path.join(repoRoot, "node_modules", ".bin", "tsx"),
    [
      path.join(repoRoot, "src", "index.ts"),
      "create",
      name,
      "-t",
      templateType,
      ...extraArgs,
      "--skip-install",
      // -y, because a flag no longer implies it. #411 makes only -y skip the
      // prompts, so without this the fixture blocks on an interactive question
      // with no TTY and dies on "readline was closed". Harmless before that
      // lands, required after.
      "-y",
    ],
    { cwd: root, encoding: "utf8" }
  );
  if (run.status !== 0) {
    throw new Error(
      `create -t ${templateType} ${extraArgs.join(" ")} exited ${run.status}\n${run.stderr}`
    );
  }
  return { projectPath: path.join(root, name), stderr: run.stderr };
}

function generate(templateType: string, name: string): string {
  return generateWith(templateType, name).projectPath;
}

// Generating a project shells out to git; give it room.
jest.setTimeout(120_000);

describe("x402 template wiring", () => {
  let projectPath: string;

  beforeAll(() => {
    projectPath = generate("x402", "x402-fixture");
  });

  afterAll(() => {
    fs.removeSync(path.dirname(projectPath));
  });

  it("writes the seller, the buyer and their config into apps/api", () => {
    for (const file of [
      "apps/api/src/index.ts",
      "apps/api/src/buyer.ts",
      "apps/api/src/x402.ts",
      "apps/api/package.json",
      "apps/api/tsconfig.json",
      "apps/api/.env.template",
      // apps/api declares a `lint` script, so it has to ship a config or
      // `turbo lint` fails for every generated project.
      "apps/api/.eslintrc.json",
    ]) {
      expect(fs.pathExistsSync(path.join(projectPath, file))).toBe(true);
    }
  });

  it("writes a setup guide that says where to actually get an API key", () => {
    const guide = fs.readFileSync(
      path.join(projectPath, "X402_SETUP.md"),
      "utf8"
    );
    // Settlement 401s without a key, so "ask someone" is not documentation.
    // The dashboard is self-service and new accounts get free credits.
    expect(guide).toContain("https://x402.celo.org");
    expect(guide).toContain("Create API key");
  });

  it("pins the seller to a real Celo facilitator and a 6-decimal USDC price", () => {
    const x402 = fs.readFileSync(
      path.join(projectPath, "apps/api/src/x402.ts"),
      "utf8"
    );
    // Both hosted facilitators, and the CAIP-2 ids they actually advertise.
    expect(x402).toContain("https://api.x402.sepolia.celo.org");
    expect(x402).toContain("https://api.x402.celo.org");
    expect(x402).toContain("eip155:11142220");
    expect(x402).toContain("eip155:42220");
    // Testnet is the default, so running the scaffold costs nothing.
    expect(x402).toContain('process.env.X402_NETWORK === "mainnet"');
    // Without this, .env is never read and the documented setup silently
    // produces a free endpoint. Node's own --env-file needs 20.6; base allows 18.
    expect(x402).toContain('import "dotenv/config"');
  });

  it("declares the x402 scripts and the paywall peer exemption on the root package", () => {
    const pkg = fs.readJsonSync(path.join(projectPath, "package.json"));
    expect(pkg.scripts["api:dev"]).toBeDefined();
    expect(pkg.scripts["api:buy"]).toBeDefined();

    // A defined script is not a runnable one. `turbo run <task>` is rejected at
    // graph construction if the task is absent from the pipeline, so `api:buy`
    // shipped broken while this test stayed green — turbo.json being the
    // thirteenth place a template type has to be threaded through, and the one
    // this suite exists to catch.
    const turbo = fs.readJsonSync(path.join(projectPath, "turbo.json"));
    expect(turbo.pipeline.buy).toBeDefined();
    expect(turbo.pipeline.dev).toBeDefined();
    // @x402/paywall drags in Solana and Algorand wallet stacks plus React 19 for a
    // browser page an API seller never renders. Leaving it unmet is deliberate.
    expect(pkg.pnpm?.peerDependencyRules?.ignoreMissing).toContain(
      "@x402/paywall"
    );
  });

  it("skips the wallet and contract scaffolding it never asked for", () => {
    expect(fs.pathExistsSync(path.join(projectPath, "apps/contracts"))).toBe(false);
    const components = fs.readdirSync(
      path.join(projectPath, "apps/web/src/components")
    );
    expect(components).not.toContain("connect-button.tsx");
  });
});

describe("other templates are unaffected", () => {
  let projectPath: string;

  beforeAll(() => {
    projectPath = generate("basic", "basic-fixture");
  });

  afterAll(() => {
    fs.removeSync(path.dirname(projectPath));
  });

  it("does not leak apps/api or the x402 guide into a basic project", () => {
    expect(fs.pathExistsSync(path.join(projectPath, "apps/api"))).toBe(false);
    expect(fs.pathExistsSync(path.join(projectPath, "X402_SETUP.md"))).toBe(false);
  });

  it("does not leak the pnpm peer exemption into a basic project", () => {
    const pkg = fs.readJsonSync(path.join(projectPath, "package.json"));
    expect(pkg.pnpm).toBeUndefined();
  });
});

/**
 * Four templates cannot honour `--wallet-provider`, for two different reasons,
 * and one of them was not cosmetic. minipay writes `connect-button.tsx` and
 * `wallet-provider.tsx`, the same two filenames the thirdweb template writes,
 * and nothing stopped both actions from running: `-t minipay --wallet-provider
 * thirdweb` aborted with "File already exists", exited 1, and left a project
 * half on disk. The other three discarded the flag in silence.
 */
describe("an explicit --wallet-provider the template cannot honour", () => {
  const roots: string[] = [];
  const keep = (g: Generated): Generated => {
    roots.push(path.dirname(g.projectPath));
    return g;
  };

  afterAll(() => {
    for (const root of roots) fs.removeSync(root);
  });

  it("does not collide with minipay's own components, and says why", () => {
    // The regression. Before this, generateWith threw here on exit 1.
    const { projectPath, stderr } = keep(
      generateWith("minipay", "mp-fixture", ["--wallet-provider", "thirdweb"])
    );

    const components = fs.readdirSync(
      path.join(projectPath, "apps/web/src/components")
    );
    // minipay's own three survive...
    expect(components).toEqual(
      expect.arrayContaining([
        "connect-button.tsx",
        "wallet-provider.tsx",
        "user-balance.tsx",
      ])
    );
    // ...and thirdweb's lib never lands beside them. This is the half of the
    // guard that was missing on the lib action while the components action
    // had it.
    expect(fs.pathExistsSync(path.join(projectPath, "apps/web/src/lib/client.ts"))).toBe(false);

    // minipay is forced to rainbowkit rather than to "none", so the packages its
    // own components import are still declared. The first version of this fix
    // forced "none" and shipped a scaffold with the components and none of what
    // they import — see the minipay default test below.
    const pkg = fs.readJsonSync(path.join(projectPath, "apps/web/package.json"));
    expect(pkg.dependencies).toHaveProperty("@rainbow-me/rainbowkit");
    expect(pkg.dependencies).toHaveProperty("wagmi");

    expect(stderr).toContain("Ignoring --wallet-provider thirdweb");
    expect(stderr).toContain("rainbowkit-based wallet components");
    expect(stderr).toContain("Using rainbowkit instead");
  });

  it("a default minipay scaffold keeps the stack its components import", () => {
    // The assertion that was missing, and the one that catches the regression
    // review found on #461: minipay's wallet-provider.tsx imports
    // RainbowKitProvider, WagmiProvider and QueryClientProvider, and
    // user-balance.tsx uses wagmi hooks. The base manifest gates all four
    // packages on walletProvider === "rainbowkit", so forcing "none" produced a
    // project whose own components import packages it does not declare.
    //
    // No flag at all: this is what every ordinary minipay user gets.
    const { projectPath } = keep(generateWith("minipay", "mp-default"));
    const pkg = fs.readJsonSync(path.join(projectPath, "apps/web/package.json"));

    for (const dep of [
      "@rainbow-me/rainbowkit",
      "wagmi",
      "viem",
      "@tanstack/react-query",
    ]) {
      expect(pkg.dependencies).toHaveProperty(dep);
    }

    // And the components that need them are actually there.
    const components = fs.readdirSync(path.join(projectPath, "apps/web/src/components"));
    expect(components).toEqual(
      expect.arrayContaining(["connect-button.tsx", "wallet-provider.tsx", "user-balance.tsx"])
    );
  });

  it("stays quiet when the flag names the provider the template requires", () => {
    // `--wallet-provider rainbowkit` on minipay is agreement, not a conflict —
    // the same case as `--wallet-provider none` on x402 below.
    const { stderr } = keep(
      generateWith("minipay", "mp-agrees", ["--wallet-provider", "rainbowkit"])
    );
    expect(stderr).not.toContain("Ignoring --wallet-provider");
  });

  it("gives the other reason for a template that ships no wallet layer", () => {
    const { projectPath, stderr } = keep(
      generateWith("x402", "x402-wallet-fixture", [
        "--wallet-provider",
        "thirdweb",
      ])
    );
    // x402 ships none, so the message must not claim it has its own.
    expect(stderr).toContain("ships no wallet layer of its own");
    expect(stderr).not.toContain("ships its own wallet components");
    expect(fs.pathExistsSync(path.join(projectPath, "apps/web/src/lib/client.ts"))).toBe(false);
  });

  it("stays quiet when the flag agrees with the forcing", () => {
    // `--wallet-provider none` is what the template gets anyway. Warning there
    // would be noise about a conflict that does not exist.
    const { stderr } = keep(
      generateWith("x402", "x402-none-fixture", ["--wallet-provider", "none"])
    );
    expect(stderr).not.toContain("Ignoring --wallet-provider");
  });

  it("still wires thirdweb for a template that can take it", () => {
    // The control. A guard that suppresses everything would pass every
    // assertion above.
    const { projectPath, stderr } = keep(
      generateWith("basic", "basic-thirdweb-fixture", [
        "--wallet-provider",
        "thirdweb",
      ])
    );
    expect(fs.pathExistsSync(path.join(projectPath, "apps/web/src/lib/client.ts"))).toBe(true);
    expect(stderr).not.toContain("Ignoring --wallet-provider");
  });
});

/**
 * #451. The hardhat template's README says to copy .env.example to .env, and
 * Hardhat 2 never reads .env by itself: with nothing loading it, PRIVATE_KEY
 * resolved to no accounts and the advertised CELO_RPC_URL /
 * CELO_SEPOLIA_RPC_URL changed nothing, with no error either way.
 */
describe("hardhat contracts read their .env", () => {
  let projectPath: string;

  beforeAll(() => {
    projectPath = generateWith("basic", "hardhat-env-fixture", ["-c", "hardhat"]).projectPath;
  });

  afterAll(() => {
    fs.removeSync(path.dirname(projectPath));
  });

  it("loads .env before the config reads process.env", () => {
    const config = fs.readFileSync(
      path.join(projectPath, "apps/contracts/hardhat.config.ts"),
      "utf8"
    );
    // A real import line, not the string inside a comment, and before any read.
    const load = config.search(/^import "dotenv\/config";$/m);
    expect(load).toBeGreaterThanOrEqual(0);
    expect(load).toBeLessThan(config.indexOf("process.env"));
    const pkg = fs.readJsonSync(path.join(projectPath, "apps/contracts/package.json"));
    expect(pkg.devDependencies.dotenv).toBeDefined();
  });

  it("lets CELO_RPC_URL and CELO_SEPOLIA_RPC_URL override forno, and falls back when empty", () => {
    const config = fs.readFileSync(
      path.join(projectPath, "apps/contracts/hardhat.config.ts"),
      "utf8"
    );
    // `||`, not `??`: .env.example ships these as empty strings, which dotenv
    // loads as "" — `??` would hand Hardhat an empty URL.
    expect(config).toContain('process.env.CELO_RPC_URL || "https://forno.celo.org"');
    expect(config).toContain(
      'process.env.CELO_SEPOLIA_RPC_URL || "https://forno.celo-sepolia.celo-testnet.org/"'
    );
  });

  it("keeps the gas reporter off when REPORT_GAS is left empty", () => {
    const config = fs.readFileSync(
      path.join(projectPath, "apps/contracts/hardhat.config.ts"),
      "utf8"
    );
    const env = fs.readFileSync(path.join(projectPath, "apps/contracts/.env.example"), "utf8");
    // .env.example ships `REPORT_GAS=`, and once dotenv loads .env that is "",
    // which `!== undefined` would read as on.
    expect(env).toMatch(/^REPORT_GAS=$/m);
    expect(config).toContain('enabled: process.env.REPORT_GAS === "true"');
  });

  it("no longer advertises an RPC variable the web app never reads", () => {
    const env = fs.readFileSync(path.join(projectPath, "apps/web/.env.template"), "utf8");
    expect(env).not.toContain("CELO_RPC_URL");
  });
});

describe("the default contract framework is Foundry (#426)", () => {
  const roots: string[] = [];
  const keep = (g: Generated): Generated => {
    roots.push(path.dirname(g.projectPath));
    return g;
  };

  afterAll(() => {
    for (const root of roots) fs.removeSync(root);
  });

  // -y with no -c: what a user who accepts every default gets.
  it("a basic project with no -c gets Foundry, not Hardhat", () => {
    const { projectPath } = keep(generateWith("basic", "default-contracts"));
    expect(fs.existsSync(path.join(projectPath, "apps/contracts/foundry.toml"))).toBe(true);
    expect(fs.existsSync(path.join(projectPath, "apps/contracts/hardhat.config.ts"))).toBe(false);
  });

  // Control: the default moved, the explicit choice did not.
  it("-c hardhat still gets Hardhat", () => {
    const { projectPath } = keep(generateWith("basic", "explicit-hardhat", ["-c", "hardhat"]));
    expect(fs.existsSync(path.join(projectPath, "apps/contracts/hardhat.config.ts"))).toBe(true);
    expect(fs.existsSync(path.join(projectPath, "apps/contracts/foundry.toml"))).toBe(false);
  });

  // The templates that default to no contracts are unchanged.
  it("x402 with no -c still gets no contracts package", () => {
    const { projectPath } = keep(generateWith("x402", "x402-default-contracts"));
    expect(fs.existsSync(path.join(projectPath, "apps/contracts"))).toBe(false);
  });
});
