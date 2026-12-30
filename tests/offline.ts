globalThis.fetch = async () => {
  throw Error('OUTBOUND_DISABLED')
}
