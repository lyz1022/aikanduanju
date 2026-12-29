// libuv 的 dev/ino 为 uint64，Node 的普通 Stats 和 BigIntStats 分别经过 Float64Array 和 BigInt64Array。
// 只核对同一份标识的两种表示。判断不同路径或时刻是否仍是同一文件，必须精确比较 BigInt。
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
export function statIdentityRepresentation(num,big){
  if(!Number.isFinite(num)||!Number.isInteger(num)||num<0||typeof big!=="bigint"||big<minInt64||big>maxInt64)return "mismatch";
  if(big>=0n&&Number(big)===num)return "direct";
  if(big<0n&&Number(BigInt.asUintN(64,big))===num)return "unsigned64";
  return "mismatch";
}
