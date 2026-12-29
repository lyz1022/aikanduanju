package cn.aikanduanju.tv;

import okhttp3.*;
import okhttp3.mockwebserver.*;
import org.json.JSONObject;
import org.junit.Test;
import java.io.IOException;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class StationTrafficTest {
    @Test public void siteAndAccountHeadersOnlyOnOriginApi() throws Exception {
        try (MockWebServer a=new MockWebServer();MockWebServer b=new MockWebServer()) {
            a.start(); b.start();
            Station site = new Station(a.url("/").toString(),"site-only","person-only");
            a.enqueue(new MockResponse().setBody("{}"));
            site.json("/health");
            RecordedRequest health=a.takeRequest(1,TimeUnit.SECONDS);
            assertNull(health.getHeader("Authorization"));
            assertNull(health.getHeader("X-Auth-Token"));
            for(String path:new String[]{"/api/offline","/api/offline/poster/local",
                    "/api/downloads/dl-name/episodes/4","/api/downloads/dl-name/episodes/4/hls/720/0.ts"}) {
                a.enqueue(new MockResponse().setBody("{}"));
                site.json(path);
                RecordedRequest media=a.takeRequest(1,TimeUnit.SECONDS);
                assertEquals("Bearer site-only",media.getHeader("Authorization"));
                assertEquals("person-only",media.getHeader("X-Auth-Token"));
                assertFalse(media.getPath().contains("only"));
            }
            b.enqueue(new MockResponse().setBody("{}"));
            a.enqueue(new MockResponse().setResponseCode(302).setHeader("Location",b.url("/api/leak")));
            assertThrows(IOException.class,()->site.json("/api/offline"));
            Request foreign = new Request.Builder().url(b.url("/api/leak")).build();
            assertThrows(IOException.class,()->site.http.newCall(foreign).execute());
            assertEquals(0,b.getRequestCount());
        }
    }

    @Test public void optInMetricsOnlyAndBoundedData() throws Exception {
        try(MockWebServer a=new MockWebServer()) {
            a.start();
            Station target=new Station(a.url("/").toString(),"","");
            Diagnostics d=new Diagnostics();
            d.configure(target,new JSONObject().put("enabled",false).put("epoch",1));
            d.sample(target,"sensitive",false,"frame",1,null);
            assertNull(a.takeRequest(150,TimeUnit.MILLISECONDS));
            a.enqueue(new MockResponse().setBody("{\"enabled\":false,\"epoch\":3}"));
            d.configure(target,new JSONObject().put("enabled",true).put("epoch",2));
            d.sample(target,"sensitive",false,"frame",85,null);
            RecordedRequest data=a.takeRequest(2,TimeUnit.SECONDS);
            assertEquals("/api/play-metrics/sample",data.getPath());
            JSONObject payload=new JSONObject(data.getBody().readUtf8());
            assertEquals(5,payload.length());
            assertEquals("other",payload.getString("source"));
            assertEquals(2,payload.getInt("epoch"));
            assertEquals("local",payload.getString("route"));
            assertEquals(85,payload.getInt("ms"));
            assertEquals("frame",payload.getString("kind"));
            d.close();
        }
    }
}
