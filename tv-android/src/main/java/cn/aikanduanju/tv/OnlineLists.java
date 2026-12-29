package cn.aikanduanju.tv;

import java.util.*;

/** One source at a time. Identity is the authorized source + series ID, never the display title. */
final class OnlineLists {
    private OnlineLists(){}

    // A filtered page can be empty in either direction. Continue the user's trip when possible.
    static int emptySearchDirection(int page,boolean more,boolean backwards){
        if(page>1&&(backwards||!more))return -1;
        return more?1:0;
    }
    // Only crossing the current result set changes the page number shown in the header.
    static String searchTurnLabel(int start,int count,int size,int direction){
        if(direction<0)return start>0?"上一屏":"上一页";
        return start+size<count?"下一屏":"下一页";
    }

    static String season(Library.Season item){
        return item.seasonKnown&&item.number>0?"第 "+item.number+" 季":"";
    }
    static String searchMeta(Library.Show show){
        Library.Season item=show.latest();
        String season=show.seasons.size()>1?show.seasons.size()+" 季":item.online?season(item):"";
        if(item.total<=0||show.seasons.size()>1)return season;
        return season+(season.isEmpty()?"":" · ")+item.total+" 集";
    }
    static boolean publicResults(List<Library.Show> shows){
        if(shows.isEmpty())return false;
        for(Library.Show show:shows)if(LocalCatalog.mature(show))return false;
        return true;
    }
    // Use only rows explicitly ranked by this platform. A recommendation position
    // or a title from another source is never evidence that a show is trending.
    static List<Library.Show> popular(String source,Directory.Page first){
        List<Library.Show> titles=new ArrayList<>();
        for(Library.Show show:first.rows){
            Library.Season s=show.latest();
            if(s.online&&source.equals(s.source)&&!LocalCatalog.mature(show)&&first.rank(show)>0)titles.add(show);
        }
        return titles;
    }
    static List<String> keywords(List<Library.Show> shows,int limit){
        if(limit<=0)return Collections.emptyList();
        Set<String> terms=new LinkedHashSet<>();
        for(Library.Show show:shows){
            String title=show.title.trim();
            if(title.isEmpty()||title.length()>80||LocalCatalog.mature(show))continue;
            terms.add(title);
            if(terms.size()>=limit)break;
        }
        return new ArrayList<>(terms);
    }

    // Index 0 is the main feature. Poster windows start at 1, 8, 15, ...
    static final class PosterRow {
        static final int WIDTH=7;
        private int clipped=-1,column;
        static int first(int index){return 1+Math.max(0,index-1)/WIDTH*WIDTH;}
        void reset(){clipped=-1;}
        int move(int index,int direction,boolean vertical,int count){
            if(!vertical){
                int next=Math.max(1,Math.min(count-1,index+direction));
                if(next!=index)reset();
                return next;
            }
            int start=first(index)+direction*WIDTH;
            if(start<1||start>=count)return index;
            if(index!=clipped)column=index-first(index);
            int next=Math.min(start+column,count-1);
            clipped=next<start+column?next:-1;
            return next;
        }
    }
    static final class Lineup {
        final List<Library.Show> cards=new ArrayList<>(),side=new ArrayList<>();
        final boolean chart;
        private final Directory.Page preview;
        Lineup(List<Library.Show> recommended,Directory.Page preview){
            this(recommended,preview,Collections.emptyList());
        }
        Lineup(List<Library.Show> recommended,Directory.Page preview,List<Library.Show> shelf){
            this.preview=preview;
            chart=preview!=null&&!preview.rows.isEmpty();
            RecommendationSlots used=new RecommendationSlots();
            for(Library.Show item:shelf)used.index(item);
            if(chart){
                Set<String> seen=new HashSet<>();
                for(Library.Show show:preview.rows){
                    if(seen.add(show.key)){side.add(show);used.reserve(show);}
                    if(side.size()==3)break;
                }
            }
            for(Library.Show show:recommended){
                if(used.contains(show))continue;
                used.reserve(show);
                if(!chart&&!cards.isEmpty()&&side.size()<3)side.add(show);
                else cards.add(show);
            }
            // A very small catalogue may consist entirely of the chart entries.
            if(cards.isEmpty()&&!recommended.isEmpty())cards.add(recommended.get(0));
        }
        int rank(Library.Show show){return chart?preview.rank(show):0;}
        boolean single(){return cards.size()==1&&side.isEmpty();}
        String keyAt(String id){
            if("hero".equals(id)&&!cards.isEmpty())return cards.get(0).key;
            if(!id.matches("[cp][0-9]+"))return null;
            List<Library.Show> items=id.charAt(0)=='c'?cards:side;
            int index=Integer.parseInt(id.substring(1));
            return index<items.size()?items.get(index).key:null;
        }
        String target(String key){
            for(int i=0;i<cards.size();i++)if(cards.get(i).key.equals(key))return i==0?"hero":"c"+i;
            for(int i=0;i<side.size();i++)if(side.get(i).key.equals(key))return "p"+i;
            return "hero";
        }
    }
    static final class Bookmark {
        int page=1,index;
        String key="";
        void remember(int number,int cursor,Library.Show show){
            page=number;index=cursor;key=show.key;
        }
        int resolve(List<Library.Show> rows){
            for(int i=0;i<rows.size();i++)if(rows.get(i).key.equals(key))return i;
            return Math.max(0,Math.min(index,rows.size()-1));
        }
    }
    static final class RankPositions {
        private final Map<List<String>,Map<Map<String,String>,PageFocus>> charts=new HashMap<>();
        PageFocus chart(String source,String section,Map<String,String> filters){
            List<String> id=Arrays.asList(source,section);
            Map<Map<String,String>,PageFocus> selections=charts.get(id);
            if(selections==null){selections=new HashMap<>();charts.put(id,selections);}
            PageFocus pages=selections.get(filters);
            if(pages==null){pages=new PageFocus();selections.put(new HashMap<>(filters),pages);}
            return pages;
        }
    }
    static final class PageFocus {
        private final Map<Integer,Bookmark> places=new HashMap<>();
        private Bookmark latest;
        void remember(int page,int index,Library.Show show){
            Bookmark place=new Bookmark();
            place.remember(page,index,show);
            places.put(page,place);latest=place;
        }
        Bookmark latest(){return latest;}
        // A directional step must always visit the adjacent row, even on a previously visited page.
        Bookmark destination(int page,boolean crossing){return crossing?null:places.get(page);}
    }
    static final class Chart {
        private final Map<Integer,Directory.Page> pages=new TreeMap<>();
        private final Map<String,Integer> positions=new HashMap<>();
        private final List<Library.Show> all=new ArrayList<>();
        final List<String> tags=new ArrayList<>();
        private final List<Library.Show> selected=new ArrayList<>();
        String tag="";
        int unfiltered;
        void accept(int page,Directory.Page data){
            pages.put(page,data);
            all.clear();positions.clear();tags.clear();selected.clear();tag="";
            // A single last page does not establish the scope of a chart.
            int expected=1;
            for(Map.Entry<Integer,Directory.Page> entry:pages.entrySet()){
                Directory.Page part=entry.getValue();
                if(entry.getKey()!=expected++||part.rows.size()>=100)return;
                if(!part.hasMore){
                    if(entry.getKey()!=pages.size())return;
                    collect();
                    return;
                }
            }
        }
        private void collect(){
            Set<String> labels=new LinkedHashSet<>();
            for(Directory.Page page:pages.values())for(Library.Show show:page.rows){
                if(positions.containsKey(show.key)){
                    // Overlapping pages indicate that the chart changed while browsing.
                    all.clear();positions.clear();return;
                }
                positions.put(show.key,page.rank(show));
                all.add(show);labels.addAll(show.latest().tags);
            }
            tags.addAll(labels);
        }
        boolean filtered(){return !tag.isEmpty();}
        int choose(String choice,int cursor){
            if(!filtered())unfiltered=cursor;
            selected.clear();
            tag=tags.contains(choice)?choice:"";
            if(!filtered())return unfiltered;
            for(Library.Show show:all)if(show.latest().tags.contains(tag))selected.add(show);
            return 0;
        }
        List<Library.Show> rows(Directory.Page page){return filtered()?selected:page.rows;}
        int rank(Directory.Page page,Library.Show show){
            Integer number=positions.get(show.key);
            return number!=null?number:page.rank(show);
        }
    }
    // Positions refer to the current page or filtered list, never the provider's ranking.
    static String range(int start,int count,int limit){
        int end=Math.min(start+limit,count);
        String visible=end==start+1?String.valueOf(end):(start+1)+"–"+end;
        return visible+" / "+count+" 部";
    }
    // Keep the current value visible when it is outside the first group of common choices.
    static List<Integer> visible(int count,int selected,int max){
        List<Integer> result=new ArrayList<>();
        int shown=count<=max?count:max-1;
        for(int i=0;i<shown;i++)result.add(i);
        if(selected>=shown&&selected<count)result.set(shown-1,selected);
        if(count>shown)result.add(-1);
        return result;
    }
}
