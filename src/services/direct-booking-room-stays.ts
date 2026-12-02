/** Only the validated server-side pricing snapshot supplies booking lines. */
export function confirmedRoomStays(
  snapshot: { id: string; roomSelection: unknown } | null,
  paymentStatus: string,
  guestCount: number,
) {
  if (snapshot?.roomSelection == null) return [];
  const lines = snapshot.roomSelection;
  if (paymentStatus !== "paid" || !Array.isArray(lines) || !lines.length) {
    throw new Error("INVALID_PAID_ROOM_SELECTION");
  }
  const seen = new Set<string>();
  const stays = lines.map(line => {
    if (!line || typeof line.lineId !== "string" || !line.lineId.trim() ||
        typeof line.categoryId !== "string" || !line.categoryId.trim() ||
        !Number.isSafeInteger(line.occupants) || line.occupants < 1 || seen.has(line.lineId)) {
      throw new Error("INVALID_ROOM_SELECTION_LINE");
    }
    seen.add(line.lineId);
    return { ...(typeof line.roomId === "string" ? { roomId: line.roomId } : {}), snapshotId: snapshot.id, lineId: line.lineId as string,
      categoryId: line.categoryId as string, occupants: line.occupants as number };
  });
  if (stays.reduce((sum, stay) => sum + stay.occupants, 0) !== guestCount) {
    throw new Error("ROOM_SELECTION_OCCUPANCY_MISMATCH");
  }
  return stays;
}
