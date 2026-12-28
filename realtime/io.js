let ioInstance = null;

function setIo(io) {
  ioInstance = io;
}

function getIo() {
  return ioInstance;
}

function emitToAdmins(event, payload) {
  if (!ioInstance) return;
  ioInstance.to('admins').emit(event, payload);
}

function emitToGuest(guestUserId, event, payload) {
  if (!ioInstance || !guestUserId) return;
  ioInstance.to(`guest:${guestUserId}`).emit(event, payload);
}

function emitToConversation(conversationId, event, payload) {
  if (!ioInstance || !conversationId) return;
  ioInstance.to(`conv:${conversationId}`).emit(event, payload);
}

module.exports = {
  setIo,
  getIo,
  emitToAdmins,
  emitToGuest,
  emitToConversation,
};
