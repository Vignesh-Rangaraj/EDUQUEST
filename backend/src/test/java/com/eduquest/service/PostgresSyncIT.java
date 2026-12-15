package com.eduquest.service;

import com.eduquest.domain.Student;
import com.eduquest.dto.SyncItemDto;
import com.eduquest.dto.SyncRequestDto;
import com.eduquest.repository.StudentRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.PostgreSQLContainer;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.*;
import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest
@EnabledIfEnvironmentVariable(named="EDUQUEST_SYNC_IT",matches="1")
class PostgresSyncIT {
    @DynamicPropertySource
    static void database(DynamicPropertyRegistry properties) {
        String jwt = UUID.randomUUID().toString() + UUID.randomUUID();
        properties.add("app.jwt.secret", () -> jwt);
        String jdbc = System.getenv("EDUQUEST_TEST_JDBC");
        if (jdbc == null) {
            var container = new PostgreSQLContainer<>("postgres:18.4");
            container.start();
            properties.add("spring.datasource.url", container::getJdbcUrl);
            properties.add("spring.datasource.username", container::getUsername);
            properties.add("spring.datasource.password", container::getPassword);
        } else {
            if (!jdbc.matches("jdbc:postgresql://127[.]0[.]0[.]1:[0-9]+/eq_study_junit_[a-z0-9]+"))
                throw new IllegalArgumentException("Use a new disposable loopback database.");
            properties.add("spring.datasource.url", () -> jdbc);
            properties.add("spring.datasource.username", () -> System.getenv("PGUSER"));
            properties.add("spring.datasource.password", () -> System.getenv("PGPASSWORD"));
        }
    }

    @Autowired SyncService sync;
    @Autowired StudentRepository students;
    @Autowired JdbcTemplate sql;

    @Test
    void concurrentRetriesAndDifferentActionIdsAwardOneCompletion() throws Exception {
        Student learner = students.findByUserAccountUsername("student_6a_1").orElseThrow();
        long activity = sql.queryForObject("""
                insert into activities(title,subject,activity_type,status,xp_reward,visible_to_students,created_at,updated_at)
                values ('JUnit fixture','MATHEMATICS','LESSON','PUBLISHED',20,true,now(),now()) returning id
                """, Long.class);
        String id = UUID.randomUUID().toString();
        String secondId = UUID.randomUUID().toString();
        int before = learner.getXp();
        var pool = Executors.newFixedThreadPool(8);
        var start = new CountDownLatch(1);
        try {
            var futures = new java.util.ArrayList<Future<Boolean>>();
            for (int i=0; i<8; i++) {
                String key = i==7 ? secondId : id;
                futures.add(pool.submit(() -> {
                    start.await(10, TimeUnit.SECONDS);
                    SyncItemDto item = new SyncItemDto(key,"COMPLETE_ACTIVITY",learner.getId(),activity,100,
                            "2025-07-01T12:00:00Z","{\"completed\":true}");
                    SyncRequestDto request = new SyncRequestDto();
                    request.setStudentId(learner.getId());
                    request.setItems(List.of(item));
                    return sync.processSync(request).isSuccess();
                }));
            }
            start.countDown();
            for (var result : futures) assertTrue(result.get(30,TimeUnit.SECONDS));
        } finally {
            pool.shutdownNow();
        }
        assertEquals(1, sql.queryForObject("select count(*) from student_xp_transactions where student_id=? and activity_id=?",Integer.class,learner.getId(),activity));
        assertEquals(2, sql.queryForObject("select count(*) from sync_queue where student_id=? and client_queue_item_id in (?,?)",Integer.class,learner.getId(),id,secondId));
        assertEquals(before+20, students.findById(learner.getId()).orElseThrow().getXp());
    }
}
