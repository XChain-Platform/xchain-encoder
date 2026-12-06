/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict'

const PRELAUNCH_SEED_SOURCES = Object.freeze({ 'BTC:mainnet': Object.freeze(['1XChain3M4uRwcHqt4XuhVBUQ8cL4qQsA', '1ReserveD3HuFyyiNrs7FVN2S6wEJydND', '1AirdropPLR7UaYMtMNN6tRhiVL39tdRrD', '1Verify1vi11HodauDsRcsKbzshUyasdW', '1Verify2BwbHv7ixwu7nUqpNcoZmMNEZ9', '1Verify3UbCvjygFEfFYDMY1pfvRUPiXF', '1Verify4AqdJ9Uup5F4rPY7LE92TC21fQ', '1Verify5mVLUKjGpSjJHQD5n86kyPM2M1', '1GrQbLt8iqX2dXgDupFQU18onuBPuYuPQj', '153SLLi79aVNTVAyVSr3eBE1bJnvR9P3jS', 'bc1qld0kqx298tgad2n7puqeecm0ahx7lt73d08el2', 'bc1qcld7e0xyj2yv60qytl2tl2uh0uj62tzv33vx3k', 'bc1qxq7ezdeqejv4quf7ydflce7n59re5lyww7pv3u', 'bc1q9w2qqxct7efgll5ls5zxe0yj9vshw2kq3mguxf', '33rEn6kS5AYBZ6kNBhLf3nkQJu4XYVoUGu', '37t67ZoU5QAi5gGqu72KKWMCEFxM2VvwGy', '1FeesxM9LTEjBYVTkynK6jfDBgvksuh2WL', '1RewardsRQTXMAytLt4bBQvPEscKsSEXt', '1Donate1GERVKPW6GFQcnGeTa8dgL6Abyp', '1Donate2LkbBrsanwCVRPWZCXAqQcvcqGz', '1Donate3GBGSZzzrS9U9gUgURYKscAE6Yn']), 'LTC:mainnet': Object.freeze(['ltc1qmmcah56dkqp366kqk58q403l987amvhw8f2yus', 'ltc1qmz4u7a0h0d3hxycsq3wfxmm2h2967r2d576ral', 'ltc1qjq8enz89uj07q9cpjrlmwnzgntsfn84xv8agnv', 'ltc1q5py7yusxldws0959fkg98pujuy3nnu7z7s4rjs', 'LXChainCN6yjHVqqS9tYzYVYZ8CCZcSx72', 'Lfees7tszAx5Gqam2fuqf6biaX3LXafM4H', 'Ldonate18tNZcVThKm5MX33EjvhaanJ6Mg', 'Ldonate2io846q2e7q8dUArh3TNnaq9ENb', 'Ldonate3FfyqbYQAYxo3qjFLcu28oUdAfn']), 'DOGE:mainnet': Object.freeze(['DAirdrop9CmEXL2YVb8sMxGztswhi51G3h', 'DAPCmsM1mAs2x1R7Y33tnzLyvTqK95m6gn', 'DSGsZveqqLBZ9yYnTKZDMTpxq7r7EkpxQg', 'D6X8bYYLmWx4ALaPGXrPgALyCsFp7ggets', 'D7CDavvMwjtiJStdw5T3psCoJW1B8t7QwB', 'DGasfpttCnTijuuoAdiJ9sXJjG7vQ5pMkW', 'DFeesjvoMoVqd9UDuwDSAxzHMF5xZFgeG9', 'DDonate1RBcwGnCRNnVtwuCmQyWW1Gn25f', 'DDonate2o3Sg4phybp92oFpkmv8S9ZhGSV', 'DDonate3FCoUgi1bxW5r9c2p75uKTLw9qE', 'DStake11cTce9dg1juCoPGuowCE9NgtNho', 'DStake2n3SeDn33CTzZsJHgKuyA8g1ncDx', 'DStake3aWpemWNPfv1TxLG3LPCX6KyD67i', 'DStake46hYEN9jQ1vA2Ap47dwBpVcKW4yQ', 'DStake5yJd2WkDFNuiHviPzsrYe5H9CM7t']) });

function isPrelaunchSeedSource (source, coin) {
    if (typeof source !== 'string' || source.length === 0) return false
    if (typeof coin !== 'string' || coin.length === 0) return false
    const key = coin + ':mainnet'
    if (!Object.prototype.hasOwnProperty.call(PRELAUNCH_SEED_SOURCES, key)) return false
    const sources = PRELAUNCH_SEED_SOURCES[key]
    return Array.isArray(sources) && sources.includes(source)
}

module.exports = { PRELAUNCH_SEED_SOURCES, isPrelaunchSeedSource }
