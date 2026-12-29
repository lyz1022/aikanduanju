package cn.aikanduanju.tv;

import java.util.HashMap;
import java.util.Map;

// Scoped to one detail visit. Browsing a season must never write viewing history.
final class DetailCursor {
    static final int PAGE=30, COLUMNS=6;
    private final Map<String,String> positions=new HashMap<>();
    private final Map<String,String> counts=new HashMap<>();
    private final EpisodePages.Memory memory=new EpisodePages.Memory();
    Library.Season season;
    Library.Detail data;
    EpisodePages.Grid grid;
    int selected;

    // Commit only after a successful request. A changed catalogue can move or
    // remove an episode; do not reuse the former list index for a different ID.
    void enter(Library.Season target,Library.Detail directory){
        if(data!=null && !data.episodes.isEmpty()){
            memory.remember(grid,selected);
            positions.put(EpisodePages.scope(season),data.episodes.get(selected).id);
        }
        season=target;
        data=directory;
        grid=new EpisodePages.Grid(season,data,PAGE);
        String key=EpisodePages.scope(season);
        counts.put(key,data.episodes.isEmpty()?"暂无可播分集":EpisodePages.count(season,data));
        int index=data.index(positions.get(key));
        selected=index>=0?index:Math.max(0,data.saved(season));
    }
    String countFor(Library.Season target){
        String count=counts.get(EpisodePages.scope(target));
        if(count!=null)return count;
        return EpisodePages.summary(target);
    }
    int pages(){return grid.pages();}
    int page(){return Math.max(0,grid.page(selected));}
    int offset(){return grid.slot(selected)%PAGE;}
    void choose(int page){selected=memory.choose(grid,selected,page);}
    void step(int direction,boolean horizontal,boolean page){
        selected=memory.move(grid,selected,direction,horizontal,page,COLUMNS);
    }
    static int move(int index,int delta,int count,int size){
        int next=index+delta;
        if(next<0)return index;
        if(next>=count)return index/size<(count-1)/size?count-1:index;
        return next;
    }
}
