package cn.aikanduanju.tv;

import static cn.aikanduanju.tv.Library.*;

// All shelves describe the last saved point. The selection cursor never becomes a mark.
final class ShelfProgress {
    static String join(String a,String b){
        return a.isEmpty()?b:b.isEmpty()?a:a+" · "+b;
    }
    static String season(Season s){return s.seasonKnown?"第 "+s.number+" 季":"";}
    static String position(Season s){
        if(!s.validPosition())return "";
        String part=s.resumeNumber>0?"第 "+s.resumeNumber+" 集":"merged".equals(s.resumeId)?"长视频":"";
        return join(join(season(s),part),s.completed()?"已看完":ChannelCatalog.watchTime(s.resumeMs));
    }
    static double fraction(Season s){
        return s.validPosition()&&s.resumeDurationMs>0?(double)s.resumeMs/s.resumeDurationMs:0;
    }
    // A local task may cover only a handful of episodes. Only a catalogue can
    // supply a season total. Keep counts of the items on the shelf separate.
    static String total(Show show,Season s,int knownTotal){
        if(knownTotal>0)return (show.seasons.size()>1?"本季共 ":"共 ")+knownTotal+" 集";
        if(show.seasons.size()>1){
            int count=LocalCatalog.ready(show);
            return join(show.seasons.size()+" 季",count>0?"现有 "+count+" 集":"");
        }
        return s.ready>0&&!s.online&&!s.validPosition()?"现有 "+s.ready+" 集":"";
    }
    static String summary(Show show,Season season,int total){
        String at=position(season);
        if(at.isEmpty())at=season(season);
        return join(at,total(show,season,total));
    }

    static final int LIST=-1,PICK=0,DETAILS=1;
    static final class Action {
        final String label;
        final boolean play,pick,details;
        Action(String label,boolean play,boolean pick,boolean details){
            this.label=label;this.play=play;this.pick=pick;this.details=details;
        }
        String title(){return play?"▶  "+label:label;}
        boolean visible(int index){return index==PICK?pick:index==DETAILS&&details;}
        int move(int from,int direction){
            int next=from+direction;
            if(next==PICK&&!pick)next+=direction;
            return next==LIST||visible(next)?next:from;
        }
    }
    static Action action(Season s,Detail detail){
        if(detail!=null){
            if(detail.episodes.isEmpty())return new Action("查看详情",false,false,false);
            int next=detail.continuation(s);
            if(next<0)return new Action("选择分集",false,false,true);
            if(next!=detail.saved(s))return new Action("播放"+detail.episodes.get(next).displayName(),true,true,true);
            return new Action("继续观看",true,detail.numbered>0,true);
        }
        return s.resumable()?new Action("继续观看",true,true,true):new Action("选择分集",false,false,true);
    }
}
