'use strict';

const MIN_ONLINE_PLAN_PRICE = 5000;

function isPlanAvailableOnline(plan) {
  const price = Number(plan?.price);
  return Number.isFinite(price) && price >= MIN_ONLINE_PLAN_PRICE;
}

module.exports = { MIN_ONLINE_PLAN_PRICE, isPlanAvailableOnline };
