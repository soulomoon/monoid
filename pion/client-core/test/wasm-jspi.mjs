// (module (import "" "w" (func (result i64))) (func (export "f") (result i64) call 0))
// The i64 result has the same boundary as bsh_wait's pointer. An unwrapped Promise cannot cross it.
export async function probe() {
  const module = await WebAssembly.compile(Uint8Array.of(
    0,97,115,109,1,0,0,0, 1,5,1,96,0,1,126, 2,6,1,0,1,119,0,0,
    3,2,1,0, 7,5,1,1,102,0,1, 10,6,1,4,0,16,0,11,
  ));
  const result = { suspending:typeof WebAssembly.Suspending, promising:typeof WebAssembly.promising };
  const load = async w => (await WebAssembly.instantiate(module, {"":{w}})).exports.f;
  const sync = await load(() => 42n);
  const direct = sync();
  result.sync = String(direct);
  if (direct !== 42n) throw new Error("Invalid synchronous result " + result.sync);
  const old = await load(() => Promise.resolve(42n));
  try { result.returned = String(old()) } catch (e) { result.control = {name:e.name, message:e.message} }
  if (!["SyntaxError", "TypeError"].includes(result.control?.name) || !/BigInt|i64/i.test(result.control.message)) {
    throw new Error("Expected i64 conversion failure " + JSON.stringify(result));
  }
  if (result.suspending !== "function" || result.promising !== "function") return result;
  const order = [];
  const call = WebAssembly.promising(await load(new WebAssembly.Suspending(() => {
    order.push("entered");
    return Promise.resolve().then(() => { order.push("answer"); return 42n });
  })));
  const pending = call();
  order.push("suspended");
  const value = await pending;
  order.push("resumed");
  if (value !== 42n || order.join() !== "entered,suspended,answer,resumed") throw new Error("JSPI did not suspend");
  return {...result, order, value:String(value)};
}
