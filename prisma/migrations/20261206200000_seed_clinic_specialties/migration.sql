INSERT INTO "clinic_specialties" ("id", "name", "description")
VALUES
    ('00000000-0000-4000-8000-000000000001', 'Ophthalmology', 'Eye and vision care'),
    ('00000000-0000-4000-8000-000000000002', 'Dermatology', 'Skin, hair, and nail care'),
    ('00000000-0000-4000-8000-000000000003', 'Dentistry', 'Oral and dental care'),
    ('00000000-0000-4000-8000-000000000004', 'Orthopedics', 'Bone, joint, and musculoskeletal care')
ON CONFLICT ("name") DO NOTHING;
