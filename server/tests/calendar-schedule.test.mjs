import test from 'node:test';
import assert from 'node:assert/strict';
import {releaseSchedules,reservationArchive} from '../calendar-schedule.mjs';

const firstId='701000000001',previousId='701000000099',seriesId='701000000019';
const role={firstId,previousId,seriesId,season:19,releaseText:'预计1月1日上线'};
const row={reserved:true,available:true,id:seriesId,season:19,previousId};
test('历史预约只匹配原预约、同系列同季号和已经核准的正式剧号，不对无证据账号生效',()=>{
  const history=reservationArchive([role]);
  const s=releaseSchedules(history);
  s.collect(firstId,row);
  assert.equal(s.label(firstId,row),role.releaseText);
  assert.equal(releaseSchedules(history).label(firstId,row),undefined);
  for(const patch of [{available:false},{reserved:false},{previousId:undefined},{previousId:firstId},{id:'701000000002'},{season:20}]){
    const other=releaseSchedules(history),candidate={...row,...patch};
    other.collect(firstId,candidate);
    assert.equal(other.label(firstId,candidate),undefined);
  }
  assert.equal(s.label('701000000002',row),undefined);
  assert.throws(()=>reservationArchive([role,role]));
  assert.throws(()=>reservationArchive([{...role,releaseText:'预计2月30日上线'}]));
});
test('多条登记以最后核准的改期为准，与轮询顺序无关，同一时刻的矛盾文案不展示',()=>{
  for(const reverse of [true,false]){
    const s=releaseSchedules(reservationArchive([role]));
    const records=[row,{...row,scheduledText:'预计1月5日上线',scheduledAt:41},
      {...row,scheduledText:'预计1月3日上线',scheduledAt:42}];
    for(const record of reverse?records.reverse():records)s.collect(firstId,record);
    assert.equal(s.label(firstId,row),'预计1月3日上线');
    s.collect(firstId,{...row,scheduledText:'预计1月4日上线',scheduledAt:42});
    assert.equal(s.label(firstId,row),undefined);
  }
});
