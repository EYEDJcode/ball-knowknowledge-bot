// utils.js

/**
 * Score a single football prediction.
 *
 * Rules:
 * 1) Exact score (e.g. "2-1" vs "2-1") → 3 points
 * 2) Matching goal-difference (e.g. "4-2" vs "3-1", or "1-3" vs "0-2") → 2 points
 *    (This applies for any non-zero margin, big or small.)
 * 3) Correct result only (right winner or draw, but wrong margin) → 1 point
 *    (e.g. "2-1" vs "3-2" is still 1 point; "1-1" vs "0-0" is 1 point for a draw)
 * 4) Otherwise → 0 points
 *
 * @param {string} pick   The user’s predicted score (e.g. "2-1")
 * @param {string} actual The actual score              (e.g. "3-2")
 * @returns {number}      Points earned
 */
export function scorePick(pick, actual) {
  if (!pick || !actual) return 0;
  if (pick === actual) return 3;

  const [pH, pA] = pick.split('-').map(Number);
  const [aH, aA] = actual.split('-').map(Number);

  const gdPick = pH - pA;
  const gdAct  = aH - aA;

  // 2 points for any non-zero goal-difference match
  if (gdPick === gdAct && gdAct !== 0) {
    return 2;
  }

  // 1 point for correct result only (includes draws)
  if (Math.sign(gdPick) === Math.sign(gdAct)) {
    return 1;
  }

  // Otherwise no points
  return 0;
}
