import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createTranscodeSettings} from '../transcode-settings.mjs';
import {probeSamples,probeFormats,trialFormat} from '../transcode-formats.mjs';
import {h264Args,hardwareDecodeArgs,hardwareScaleFilter,selectForInput,selectTranscodeEncoder,
  transcodeAttempts,transcodeEncoderInfo,resetTranscodeEncoderCache} from '../transcode.mjs';

const pass={available:true,transcode:true,reason:''};
const fail={available:false,transcode:false,reason:'示例不可用'};
const decodeOnly={available:true,transcode:false,reason:'仅解码通过'};
const matrix={
  vaapi:pass,qsv:pass,hevc:fail,
  formats:{
    h264_8:{vaapi:pass,qsv:pass},hevc_8:{vaapi:pass,qsv:fail},hevc_10:{vaapi:decodeOnly,qsv:fail},
    vvc:{vaapi:fail,qsv:fail}
  }
};
const avc={codec:'h264',profile:'High',pixFmt:'yuv420p',bitDepth:8};
const main={codec:'hevc',profile:'Main',pixFmt:'nv12',bitDepth:8};
const high={codec:'hevc',profile:'Main 10',pixFmt:'p010le',bitDepth:10};
const auto={mode:'adaptive',hevc:false};
const route=info=>[info.decoder,info.active];
const allow=()=>{};
function env(t) {
  const saved={...process.env};
  process.env.HONGGUO_HEVC_TRANSCODE='1';
  process.env.TRANSCODE_ENCODER='x264';
  resetTranscodeEncoderCache();
  t.after(()=>{process.env=saved;resetTranscodeEncoderCache();});
}

test('三条合成码流按实际 profile 与位深分别解码五帧，软件编码不依赖设备 HEVC 编码能力',()=>{
  for(const [key,meta] of Object.entries({h264_8:avc,hevc_8:main,hevc_10:high})){
    const bytes=Buffer.from(probeSamples[key],'base64');
    const inspect=(input,codec)=>JSON.parse(execFileSync('ffprobe',['-v','error','-f',codec,'-i','pipe:0',
      '-count_frames','-show_entries','stream=codec_name,pix_fmt,profile,nb_read_frames','-of','json'],
      {input,timeout:5000})).streams[0];
    assert.deepEqual(inspect(bytes,meta.codec),{codec_name:meta.codec,profile:meta.profile,
      pix_fmt:meta.bitDepth===10?'yuv420p10le':'yuv420p',nb_read_frames:'5'});
    const encoded=execFileSync('ffmpeg',['-v','error','-nostdin','-xerror','-threads','1','-f',meta.codec,'-i','pipe:0',
      '-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-f','h264','pipe:1'],{input:bytes,timeout:5000});
    assert.equal(inspect(encoded,'h264').nb_read_frames,'5');
  }
});

test('按实际输入格式逐一选择同一后端，未核实、旋转、VVC 和只通过解码的格式不误报全链路',t=>{
  env(t);
  const info=selectTranscodeEncoder(auto,matrix);
  assert.equal(info.configured,'adaptive');
  const select=meta=>route(selectForInput(info,meta));
  assert.deepEqual(select(avc),['qsv','qsv']);
  assert.deepEqual(select(main),['vaapi','vaapi']);
  assert.deepEqual(select(high),['software','qsv']);
  for(const meta of [{...main,rotated:true},{...main,bitDepth:10},{...main,profile:'Main 10'},
    {...main,pixFmt:''},{...avc,pixFmt:'yuv444p'},{...avc,profile:'High 4:2:2'},
    {codec:'hevc'},{codec:'vvc'},{}]) assert.deepEqual(select(meta),['software','qsv']);
  assert.equal(info.active,'qsv');
  assert.equal(info.hevcDecoder,'software');
  const reverse={...matrix,formats:{...matrix.formats,hevc_10:{vaapi:pass,qsv:fail}}};
  const enabled=selectTranscodeEncoder(auto,reverse);
  assert.deepEqual(route(selectForInput(enabled,{...high,pixFmt:'yuv420p10le'})),['vaapi','vaapi']);
  process.env.HONGGUO_HEVC_TRANSCODE='0';
  const disabled=selectTranscodeEncoder(auto,reverse);
  assert.deepEqual(route(selectForInput(disabled,high)),['software','qsv']);
  assert.deepEqual(route(selectForInput(disabled,avc)),['qsv','qsv']);
});

test('按格式失败时先保留硬编，随后纯软件。手动模式仍按原路径回退',t=>{
  env(t);
  const adaptive=selectTranscodeEncoder(auto,matrix);
  assert.deepEqual(transcodeAttempts(selectForInput(adaptive,main)).map(route),
    [['vaapi','vaapi'],['software','vaapi'],['software','x264']]);
  assert.deepEqual(transcodeAttempts(selectForInput(adaptive,high)).map(route),
    [['software','qsv'],['software','x264']]);
  const manual=selectTranscodeEncoder({mode:'vaapi',hevc:true},{...matrix,hevc:pass});
  assert.deepEqual(transcodeAttempts(selectForInput(manual,main)).map(route),[['vaapi','vaapi'],['software','x264']]);
  assert.deepEqual(route(selectForInput(manual,avc)),['software','vaapi']);
  assert.equal(transcodeAttempts({active:'x264'}).length,1);
});

test('只有对应格式的硬解才启用设备输入和缩放，QSV 限制硬件实现，VVC 不走该路径',()=>{
  assert.deepEqual(hardwareDecodeArgs('qsv','vvc'),[]);
  assert.deepEqual(hardwareDecodeArgs('unknown','hevc'),[]);
  assert.deepEqual(hardwareDecodeArgs('qsv','h264').slice(-2),['-c:v','h264_qsv']);
  for(const backend of ['qsv','vaapi']){
    const args=h264Args({kind:'hevc-stream',hasAudio:true},{encoder:backend,hevcDecoder:backend});
    assert.ok(args.indexOf('-hwaccel')>=0&&args.indexOf('-hwaccel')<args.indexOf('-i'));
    assert.equal(args[args.indexOf('-hwaccel_output_format')+1],backend);
    assert.equal(args[args.indexOf('-vf')+1],'scale_'+backend+'=format=nv12');
    assert.equal(args[args.lastIndexOf('-c:v')+1],'h264_'+backend);
    assert.equal(hardwareScaleFilter(backend,720,1280),'scale_'+backend+'=w=720:h=1280:format=nv12');
    if(backend==='qsv'){
      assert.match(args[args.indexOf('-init_hw_device')+1],/^qsv=akq:hw(?:,child_device=\/dev\/dri\/renderD\d+)?$/);
      assert.ok(args.includes('hevc_qsv'));
    }
    for(const staged of [{kind:'hevc',mp4File:'test'},{kind:'vvc',vFile:'test'}])
      assert.ok(!h264Args(staged,{encoder:backend,hevcDecoder:staged.kind==='vvc'?backend:'software'}).includes('-hwaccel'));
  }
  assert.throws(()=>hardwareScaleFilter('qsv','test',720));
});

test('试转矩阵独立检测解码，不从硬编推测。无设备或不支持的位深不再启动无用进程',()=>{
  const probes=[];
  const result=probeFormats({encoders:{vaapi:fail,qsv:pass},hevc:true,disabled:{qsv:'未挂载'},
    run:(args,bytes)=>{
      probes.push(bytes.length);
      assert.ok(!args.includes('h264_vaapi'));
      const ten=args.includes('hwdownload,format=p010le');
      return Buffer.alloc(320*192*5*(ten?3:1.5));
    }});
  assert.equal(probes.length,3);
  assert.equal(result.hevc_10.vaapi.available,true);
  assert.equal(result.hevc_10.vaapi.transcode,false);
  assert.equal(result.hevc_10.decoder,'software');
  assert.equal(result.h264_8.qsv.available,false);
  assert.equal(result.vvc.decoder,'software');
  assert.equal(trialFormat('hevc_10','vaapi',{canEncode:false,run:()=>Buffer.alloc(320*192*5*3-1)}).available,false);
  const skipped=probeFormats({encoders:{vaapi:fail,qsv:fail},hevc:false,disabled:{qsv:'无',vaapi:'无'},
    run:()=>assert.fail('没有可检测的硬件')});
  assert.equal(skipped.hevc_10.encoder,'x264');
});

test('旧设置表按需添加兼容标记。手动策略、事务失败和换机重启不会污染先前的转码快照',async t=>{
  env(t);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const create=probe=>createTranscodeSettings({db,probe:async()=>probe});
  const api=create(matrix);
  await api.change({action:'save',mode:'qsv',hevc:false},allow);
  const columns=()=>db.prepare('PRAGMA table_info(transcode_settings)').all().map(r=>r.name);
  assert.deepEqual(columns(),['id','mode','hevc']);
  await api.change({action:'probe'},allow);
  await assert.rejects(api.change({action:'save',mode:'adaptive',hevc:true},allow),{code:'BAD_INPUT'});
  assert.deepEqual(columns(),['id','mode','hevc']);
  assert.equal(api.status().mode,'qsv');
  const saved=await api.change({action:'save',...auto},allow);
  assert.equal(saved.mode,'adaptive');
  assert.equal(saved.current.formats.hevc_8.decoder,'vaapi');
  assert.deepEqual([...columns()],['id','mode','hevc','adaptive']);
  assert.equal(db.prepare('SELECT mode FROM transcode_settings').get().mode,'inherit');
  const first=transcodeEncoderInfo();
  assert.deepEqual(route(transcodeEncoderInfo(main)),['vaapi','vaapi']);
  const restart=create({vaapi:fail,qsv:fail,hevc:fail,formats:{}});
  await restart.start();
  assert.equal(restart.status().mode,'adaptive');
  assert.deepEqual(route(transcodeEncoderInfo(main)),['software','x264']);
  assert.deepEqual(route(selectForInput(first,main)),['vaapi','vaapi']);
  db.exec("CREATE TRIGGER deny BEFORE UPDATE OF adaptive ON transcode_settings BEGIN SELECT RAISE(ABORT,'test'); END");
  await assert.rejects(restart.change({action:'save',mode:'x264',hevc:false},allow));
  assert.equal(create(matrix).status().mode,'adaptive');
  db.exec('DROP TRIGGER deny');
  await restart.change({action:'save',mode:'x264',hevc:false},allow);
  assert.equal(create(matrix).status().mode,'x264');
});

test('完整转码探针必须产生五帧并正常结束，QSV 与 VAAPI 都实际传入缩放和位深转换',()=>{
  for (const name of ['qsv','vaapi']) {
    const options={
      canEncode:true,
      encodeArgs:(backend,deviceFrames,width,height)=> {
        assert.equal(deviceFrames,true);
        return ['-vf',hardwareScaleFilter(backend,width,height),'-c:v','h264_'+backend];
      },
    };
    for(const [text,valid] of [['frame=5\nprogress=end\n',true],['frame=4\nprogress=end\n',false],
      ['frame=5\nprogress=continue\n',false],['header only',false]]){
      const outcome=trialFormat('hevc_10',name,{...options,run:args=>{
        if(args.includes('rawvideo'))return null;
        assert.ok(args.includes('scale_'+name+'=w=256:h=144:format=nv12'));
        assert.ok(args.includes('h264_'+name));
        return Buffer.from(text);
      }});
      assert.equal(outcome.transcode,valid);
    }
  }
});

test('未验证的新模式不借用旧设备结果。不支持的同名环境变量不改部署默认行为',async t=>{
  env(t);
  const missing=selectTranscodeEncoder(auto,null);
  assert.deepEqual(route(selectForInput(missing,main)),['software','x264']);
  process.env.TRANSCODE_ENCODER='adaptive';
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const api=createTranscodeSettings({db});
  await api.start();
  assert.equal(transcodeEncoderInfo().active,'x264');
  const state=api.status();
  assert.equal(state.mode,'inherit');
  assert.equal(state.capabilities,null);
  assert.equal(state.current.formats,undefined);
  assert.match(state.current.reason,/未知 TRANSCODE_ENCODER/);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='transcode_settings'").get().n,0);
});

test('部署 auto/auto 按格式试转，支持 Intel QSV、AMD VAAPI 和无设备 CPU，保留用户选择',async t=>{
  env(t);
  process.env.TRANSCODE_ENCODER='auto';
  process.env.TRANSCODE_HEVC_HWACCEL='auto';
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const [device,cap,expected] of [
    ['Intel',{qsv:pass,vaapi:pass,hevc:pass},['qsv','qsv']],
    ['AMD',{qsv:fail,vaapi:pass,hevc:pass},['vaapi','vaapi']],
    ['CPU',{qsv:fail,vaapi:fail,hevc:fail},['software','x264']],
  ]){
    resetTranscodeEncoderCache();
    let count=0;
    const api=createTranscodeSettings({db,probe:async()=>{++count;return {
      ...cap,device:{vendor:device},formats:{hevc_8:cap,hevc_10:{qsv:fail,vaapi:fail}}
    };}});
    await api.start();
    assert.equal(count,1);
    assert.equal(api.status().mode,'inherit');
    assert.equal(api.status().current.configured,'adaptive');
    assert.deepEqual(route(transcodeEncoderInfo(main)),expected);
    assert.deepEqual(route(transcodeEncoderInfo(high)),['software',expected[1]]);
    assert.deepEqual(route(transcodeEncoderInfo({codec:'vvc'})),['software',expected[1]]);
  }
  const saved=createTranscodeSettings({db,probe:async()=>matrix});
  await saved.change({action:'save',mode:'x264',hevc:false},allow);
  const restart=createTranscodeSettings({db,probe:()=>assert.fail('不覆盖已保存的 CPU 设置')});
  await restart.start();
  assert.deepEqual(route(transcodeEncoderInfo(main)),['software','x264']);
});

test('部署 auto/off 不启用分格式硬解，保留只请求编码的行为',t=>{
  env(t);
  process.env.TRANSCODE_ENCODER='auto';
  process.env.TRANSCODE_HEVC_HWACCEL='off';
  const info=selectTranscodeEncoder({mode:'inherit'},matrix);
  assert.equal(info.configured,'auto');
  assert.deepEqual(route(selectForInput(info,main)),['software','qsv']);
});
