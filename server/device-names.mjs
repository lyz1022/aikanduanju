// 设备名只取本站可识别的系统和浏览器标签，不存完整请求头、版本、品牌或硬件型号。
import {fail} from './errors.mjs';

const types={desktop:'电脑',phone:'手机',tablet:'平板电脑',tv:'电视',browser:'浏览器'};

export function deviceAlias(name) {
  if(typeof name!=='string'||/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name))
    throw fail('BAD_INPUT','设备备注不能包含控制字符或不可见格式符');
  const value=name.trim().normalize('NFC');
  if([...value].length>24)throw fail('BAD_INPUT','设备备注最多 24 个字');
  return value;
}

const browsers=[
  [/MicroMessenger\//i,'微信'],[/AlipayClient\//i,'支付宝'],[/\b(?:Edg|EdgA|EdgiOS|Edge)\//i,'Edge'],
  [/\b(?:Opera|OPR|OPiOS)\//i,'Opera'],[/\b(?:FxiOS|Firefox)\//i,'Firefox'],
  [/\bSamsungBrowser\//i,'三星浏览器'],[/\bHuaweiBrowser\//i,'华为浏览器'],
  [/\bM?QQBrowser\//i,'QQ 浏览器'],[/\bUCBrowser\//i,'UC 浏览器'],
  [/\bwv\b/i,'应用内浏览器'],[/\b(?:Chrome|Chromium|CriOS)\//i,'Chrome'],
  [/\bVersion\/[^ ]+ .*Safari\//i,'Safari']
];

export function deviceName(device,userAgent) {
  const kind=Object.hasOwn(types,device)?types[device]:types.browser;
  if(typeof userAgent!=='string'||userAgent.length>2048||/[\x00-\x1f\x7f]/.test(userAgent))return kind;
  const ua=userAgent;
  const os=/\biPad\b/i.test(ua)||/Macintosh.*Mobile\//i.test(ua)?'iPadOS':
    /\biPhone\b|\biPod\b/i.test(ua)?'iOS':
    /\bHarmonyOS/i.test(ua)?'HarmonyOS':
    /\bWindows\b/i.test(ua)?'Windows':
    /\bAndroid\b/i.test(ua)?'Android':
    /\bCrOS\b/.test(ua)?'ChromeOS':
    /\bMacintosh\b/i.test(ua)?'macOS':
    /\bLinux\b/i.test(ua)?'Linux':'';
  const browser=browsers.find(([pattern])=>pattern.test(ua))?.[1];
  return [os,browser].filter(Boolean).join(' · ')||kind;
}
