package cn.aikanduanju.tv;

import java.util.*;

// A chart preview can move a recommendation from the main row to the side.
// Capture both the stable item key and the former slot before replacing data.
final class OnlineAnchor {
    private final String key;
    private final int slot;
    private final boolean side;
    OnlineAnchor(String target,int cursor,List<Library.Show> rows,OnlineLists.Lineup lineup){
        String selected=lineup==null?null:lineup.keyAt(target);
        side=selected!=null&&target.startsWith("p");
        slot=side?Integer.parseInt(target.substring(1)):cursor;
        key=selected!=null?selected:cursor>=0&&cursor<rows.size()?rows.get(cursor).key:"";
    }
    int position(List<Library.Show> rows){
        for(int i=0;i<rows.size();i++)if(key.equals(rows.get(i).key))return i;
        return Math.max(0,Math.min(slot,rows.size()-1));
    }
    String home(OnlineLists.Lineup lineup){
        String id=lineup.target(key);
        if(key.equals(lineup.keyAt(id)))return id;
        if(side&&!lineup.side.isEmpty())return "p"+position(lineup.side);
        int next=position(lineup.cards);
        return next==0?"hero":"c"+next;
    }
}
