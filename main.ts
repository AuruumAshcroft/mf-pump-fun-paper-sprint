// mf-pump-fun-paper-sprint: entrypoint for the make.fun Pump.fun Paper Sprint.
//
// Paper SOL only: the house replay scorer simulates every fill on recorded
// pump.fun chain data; nothing here touches a real wallet, RPC, or network.
// The grader runs `node /bot/main.ts`; strategy.ts holds the trading logic and
// vendor/makefun-bot.ts is the kit SDK shim, vendored byte for byte.
//
// Before handing the strategy to the shim, this entrypoint validates its
// parameters: a mis-typed knob should fail loudly at startup, not silently
// trade a broken configuration for six hours.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

function validateParams(p: Params): void {
  const problems: string[] = [];
  const check = (ok: boolean, message: string) => {
    if (!ok) problems.push(message);
  };
  for (const [key, value] of Object.entries(p)) {
    check(typeof value === 'number' && Number.isFinite(value), `${key} must be a finite number`);
  }
  check(p.bMinDevBuy >= 0 && p.bMinDevBuy < p.bMaxDevBuy, 'clean-launch dev-buy window is empty');
  check(p.bInitial > 0 && p.bInitial <= p.bStake, 'clean-launch initial exceeds its stake');
  check(p.cDdMin > 0 && p.cDdMin < p.cDdMax && p.cDdMax < 1, 'absorption-dip drawdown band is invalid');
  check(p.cInitial > 0 && p.cInitial <= p.cStake, 'absorption-dip initial exceeds its stake');
  check(p.cMinRq > 0 && p.cMinBuyers >= 1 && p.cMinNet > 0, 'absorption-dip filters must be positive');
  check(p.maxSellShare > 0 && p.maxSellShare <= 1, 'maxSellShare must be a share');
  check(p.maxBuyerShare > 0 && p.maxBuyerShare <= 1, 'maxBuyerShare must be a share');
  check(p.addStep > 0 && p.addGrowth > 0, 'pyramid step/growth must be positive');
  check(p.minBuySol >= 0.01, 'minBuySol below the 0.01 SOL guardrail round-trip floor');
  check(p.buySlipBps >= 0 && p.buySlipBps <= 10_000, 'buySlipBps out of range');
  check(p.maxMain >= 1 && p.maxMain <= 5, 'maxMain must leave room within the 5-position cap');
  check(p.maxExposureSol > 0 && p.maxExposureSol <= 10, 'exposure cap exceeds the 10 SOL bankroll');
  check(p.stopLoss > 0 && p.stopLoss < 0.5, 'stopLoss must sit inside the 50% drawdown guardrail');
  check(p.trail > 0 && p.trail < 1 && p.trailArm >= 0, 'trailing stop parameters invalid');
  check(p.tpMultiple === 0 || p.tpMultiple > 1, 'tpMultiple must be off (0) or above 1');
  check(p.ddHalt > 0 && p.ddHalt < 0.5, 'drawdown halt must trigger before the guardrail');
  check(p.targetTrips >= 20, 'probe target below the 20-coin guardrail');
  check(p.probeSol >= 0.01, 'probe size below the guardrail round-trip floor');
  check(p.paceSecs > 0 && p.probeMinRq > 0, 'probe pacing parameters must be positive');
  if (problems.length > 0) {
    throw new Error(`invalid strategy parameters: ${problems.join('; ')}`);
  }
}

validateParams(DEFAULT_PARAMS);
await runBot(createStrategy(DEFAULT_PARAMS));
