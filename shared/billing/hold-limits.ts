// Default reservation when a request's cost is unknown. A wallet hold can
// shrink to the available balance, but a Quest backup always reserves at
// least this much of the shared daily budget.
export const UNSIZED_HOLD = 0.25;

/**
 * Most that paid-only backups funded by Quest credit may cost us each UTC day,
 * in dollars of provider cost (not the price the caller pays). Each backup
 * sets its wallet hold aside from the day's total before it starts, so
 * requests running at once cannot pass the cap together; settlement then
 * corrects the total to the real cost. Only a backup that costs more than its
 * hold can overshoot.
 */
export const QUEST_BACKUP_DAILY_CAP = 25;
