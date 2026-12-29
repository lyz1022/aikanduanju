package cn.aikanduanju.tv;

import static org.junit.Assert.*;
import java.io.*;
import java.util.*;
import org.json.*;
import org.junit.Test;
import okhttp3.mockwebserver.*;

public class LocalTitleSearchTest {
    private LocalTitleSearch dictionary()throws IOException{
        try(InputStream input=new FileInputStream("src/main/assets/"+LocalTitleSearch.ASSET)){
            return LocalTitleSearch.read(input);
        }
    }
    private JSONObject row(String id,String series,String title)throws JSONException{
        return new JSONObject().put("source","red").put("seriesId",id).put("seriesName",series)
            .put("title",title).put("groupId",series).put("ready",1);
    }
    @Test public void literalAndInitialsMatchSeriesOrSeasonWithoutChangingOrder()throws Exception{
        LocalTitleSearch search=dictionary();
        List<Library.Show> all=Library.group(new JSONArray()
            .put(row("1","签到成魔","签到成魔 · 第1季"))
            .put(row("2","山海游记","新作 3D版"))
            .put(row("3","山海游记","新作 · 第2季").put("season",2)));
        for(String q:new String[]{"QDCM","  qDcM  ","ＱＤＣＭ","签到","成魔","QDCMD1J"}){
            assertEquals(q,Collections.singletonList(all.get(0)),search.find(all,q));
        }
        for(String q:new String[]{"shyj","3d","新作","XZ3DB","XZD2J","2"}){
            assertEquals(q,Collections.singletonList(all.get(1)),search.find(all,q));
        }
        assertEquals(all,search.find(all,"第"));
        for(String q:new String[]{"","  ","签成","QCM","XZ3A","错别字"})assertTrue(search.find(all,q).isEmpty());
        assertThrows(IOException.class,()->LocalTitleSearch.read(new ByteArrayInputStream(new byte[0])));
    }
    @Test public void unknownLettersCannotBridgeTwoIdeographsAndHiddenSeasonsStayHidden()throws Exception{
        LocalTitleSearch search=dictionary();
        Library.Show show=new Library.Show("x","山海");
        show.seasons.add(new Library.Season(row("1","山海","山海")));
        show.seasons.add(new Library.Season(row("2","山海","签到成魔").put("adult",true)));
        List<Library.Show> all=Collections.singletonList(show);
        assertTrue(search.find(Library.visibleShows(all,false),"QDCM").isEmpty());
        assertEquals(all,search.find(Library.visibleShows(all,true),"QDCM"));
        for(String barrier:new String[]{"\u5159","\uD840\uDC00","Ω"}){
            show.title="签"+barrier+"到";
            assertTrue(search.find(Library.visibleShows(all,false),"QD").isEmpty());
            assertEquals(1,search.find(all,show.title).size());
        }
    }
    @Test public void extendedSearchPreservesOriginalQueryAcrossEmptyPages()throws Exception{
        try(MockWebServer server=new MockWebServer()){
            server.start();
            Station station=new Station(server.url("/").toString(),"","session",true);
            JSONObject platform=new JSONObject().put("id","red").put("name","红果");
            JSONObject permissions=new JSONObject().put("platforms",new JSONArray().put(platform));
            Directory policy=new Directory(new JSONObject().put("permissions",permissions),false);
            String q="临死 师尊";
            boolean extra=false;
            for(int page=1;page<=3;page++){
                JSONArray items=new JSONArray();
                if(page!=2)items.put(new JSONObject().put("id","m"+page).put("title","临死之前我吻了师尊"));
                JSONObject reply=new JSONObject().put("items",items).put("hasMore",page<3).put("continueExtra",true);
                server.enqueue(new MockResponse().setBody(reply.toString()));
                Directory.Page result=policy.page(station,"red",q,page,extra);
                RecordedRequest request=server.takeRequest();
                assertEquals(q,request.getRequestUrl().queryParameter("q"));
                assertEquals(page==1?null:"1",request.getRequestUrl().queryParameter("extra"));
                assertEquals("red",request.getRequestUrl().queryParameter("source"));
                assertEquals(page==2,result.rows.isEmpty());
                assertEquals(page<3,result.hasMore);
                extra=result.continueExtra;
            }
            server.enqueue(new MockResponse().setBody("{\"items\":[]}"));
            assertFalse(policy.page(station,"red","新词",1,true).continueExtra);
            assertNull(server.takeRequest().getRequestUrl().queryParameter("extra"));
            assertThrows(Station.Denied.class,()->policy.page(station,"hidden",q,2,true));
            assertEquals(4,server.getRequestCount());
        }
    }
}
