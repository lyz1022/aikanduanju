package cn.aikanduanju.tv;

import java.util.HashMap;
import java.util.Map;

// Browser cursors belong to one picker visit, never to the member's watch history.
final class PlayerMenus {
    enum Tool { SEASON, RANGE, LOCATE, RETRY }
    enum Entry { DEFAULT, EPISODES, SETTINGS, SIMILAR }
    enum Area { FULL, DRAWER, END }
    enum Playback {
        PLAYING("播放中"), PAUSED("已暂停"), BUFFERING("正在缓冲"), ENDED("已播完"), ERROR("播放中断");
        final String label;
        Playback(String label){this.label=label;}
    }
    static Playback playback(boolean failed,boolean ended,boolean ready,boolean play){
        if(failed)return Playback.ERROR;
        if(ended)return Playback.ENDED;
        if(!ready)return Playback.BUFFERING;
        return play?Playback.PLAYING:Playback.PAUSED;
    }
    // Keep the drawer's labels and 3-column grid within 5% overscan.
    static final int LEFT=660, END_TOP=332, RAIL_X=LEFT+14;
    static final int GRID_TOP=118, ROW_STEP=35, PAGE_LABEL_Y=493;

    // Scale the original 16:9 viewport as a unit. In particular, neither "stretch"
    // nor "original size" should treat the remaining space as a new screen ratio.
    static final class Frame {
        final int left,top,width,height;
        final float scale;
        Frame(Area area,int screenWidth,int screenHeight){
            boolean drawer=area==Area.DRAWER;
            scale=drawer?LEFT/960f:area==Area.END?END_TOP/540f:1f;
            width=Math.round(screenWidth*scale);
            height=Math.round(screenHeight*scale);
            left=drawer?0:(screenWidth-width)/2;
            top=drawer?(screenHeight-height)/2:0;
        }
        int[] surface(float source,int naturalWidth,int naturalHeight,int mode,float zoom){
            float w=width,h=height;
            float ratio=mode==4?16f/9:mode==5?9f/16:mode==6?4f/3:source;
            if(mode==3){w=naturalWidth*scale;h=naturalHeight*scale;}
            else if(mode!=2){
                if((ratio>w/h)!=(mode==1))h=w/ratio;
                else w=h*ratio;
            }
            return new int[]{Math.max(1,Math.round(w*zoom)),Math.max(1,Math.round(h*zoom))};
        }
    }
    private final Map<String,String> cursors=new HashMap<>();
    private Tool tool;

    void open(){
        cursors.clear();
        tool=null;
    }
    void remember(String season,String episode){cursors.put(season,episode);}
    String cursor(String season){return cursors.get(season);}
    void focusTool(int slot,int count,boolean seasons){
        if(slot<0||slot>=count)return;
        tool=slot==count-1?Tool.LOCATE:seasons&&slot==0?Tool.SEASON:Tool.RANGE;
    }
    void focusTool(int slot,int count,boolean seasons,boolean retry){
        if(retry&&slot==count-1)tool=Tool.RETRY;
        else focusTool(slot,count-(retry?1:0),seasons);
    }
    int toolSlot(int count,boolean seasons){
        if(tool==Tool.LOCATE)return count-1;
        if(tool==Tool.RANGE&&count>(seasons?2:1))return seasons?1:0;
        return 0;
    }
    int toolSlot(int count,boolean seasons,boolean retry){
        if(retry&&tool==Tool.RETRY)return count-1;
        return toolSlot(count-(retry?1:0),seasons);
    }
    static int playingIndex(Library.Detail refreshed,Library.Episode current){
        int index=refreshed.index(current.id);
        return index>=0&&refreshed.episodes.get(index).number==current.number?index:-1;
    }
    static long startPosition(Library.Episode episode,Long temporary,boolean restart){
        if(restart)return 0;
        return temporary!=null?temporary:episode.resume();
    }
    static String episodeLabel(Library.Season season,Library.Episode episode){
        return (season.seasonKnown?"第 "+season.number+" 季  ":"")+episode.displayName();
    }
    static int endSlot(Entry origin,boolean episodes,boolean next){
        if(origin==Entry.SETTINGS)return 1+(episodes?1:0)+(next?1:0);
        if(origin==Entry.EPISODES&&episodes)return 1;
        return next?(episodes?2:1):0;
    }
    // A known later number establishes a hole. A declared total alone can also
    // include episodes which have not yet been published.
    static String barrier(int number,int following,int total,boolean waiting,boolean pending,boolean conflict,boolean finished){
        if(number==0)return finished?"已播完":"";
        if(pending)return "请手动选集";
        if(conflict)return "集号重复，请手动选集";
        if(following==number+1)return "";
        if(following>number+1)return waiting?"等待第 "+(number+1)+" 集更新":"第 "+(number+1)+" 集暂缺";
        if(total>number)return waiting?"等待第 "+(number+1)+" 集更新":"第 "+(number+1)+" 集暂不可播";
        return waiting?"等待更新":finished?total==number?"本季已播完":"本集已播完":"";
    }
    static String ending(String barrier,boolean autoplay){
        if(!barrier.isEmpty())return barrier;
        return autoplay?"本集已播完":"本集已播完，连播已关闭";
    }
    static float partial(long position,long duration){
        return position>0&&duration>0&&position<duration*.95?(float)position/duration:0;
    }
    static String sourceLabel(String label,int shortSide){
        return "原画".equals(label)&&shortSide>0?label+" · "+shortSide+"P":label;
    }
}
