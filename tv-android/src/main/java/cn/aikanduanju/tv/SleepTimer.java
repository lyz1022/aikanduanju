package cn.aikanduanju.tv;

/** Belongs to one player visit. All time arguments use elapsed realtime. */
final class SleepTimer {
    enum Choice {
        OFF("关闭",0,0),
        MINUTES_15("15 分钟后",15,0),
        MINUTES_30("30 分钟后",30,0),
        MINUTES_60("60 分钟后",60,0),
        THIS_EPISODE("本集结束",0,1),
        TWO_EPISODES("再看 2 集",0,2),
        THREE_EPISODES("再看 3 集",0,3);

        final String title;
        final int minutes,episodes;
        Choice(String title,int minutes,int episodes){
            this.title=title;this.minutes=minutes;this.episodes=episodes;
        }
    }

    private Choice choice=Choice.OFF;
    private long deadline;

    Choice choice(){return choice;}
    void clear(){set(Choice.OFF,0);}
    void set(Choice value,long now){
        choice=value;
        deadline=choice.minutes>0?now+choice.minutes*60000L:0;
    }
    boolean due(long now){return deadline>0&&now>=deadline;}
    long delay(long now){return deadline>0?Math.max(0,deadline-now):-1;}
    boolean blocksNext(long now,long untilEnd){
        return choice==Choice.THIS_EPISODE||deadline>0&&delay(now)<=Math.max(0,untilEnd);
    }
    // Called only once per natural end. A manual change never consumes a slot.
    boolean naturalEnd(long now){
        if(due(now)||choice==Choice.THIS_EPISODE){
            clear();
            return true;
        }
        if(choice==Choice.THREE_EPISODES)choice=Choice.TWO_EPISODES;
        else if(choice==Choice.TWO_EPISODES)choice=Choice.THIS_EPISODE;
        return false;
    }
    String summary(long now){
        if(choice==Choice.OFF)return "关";
        if(choice==Choice.THIS_EPISODE)return choice.title;
        if(choice.episodes>0)return "剩 "+choice.episodes+" 集";
        long ms=delay(now);
        return ms>=60000?"剩 "+((ms+59999)/60000)+" 分钟":"剩 "+((ms+999)/1000)+" 秒";
    }
}
